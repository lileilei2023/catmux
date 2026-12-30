#!/usr/bin/env bash
# VPS 体检 v4.0：服务器质量评分 + 国内经此机访问海外体验评分
# 查看帮助: bash vpstest.sh -h
set -u
export LC_ALL=C
VERSION=4.0

usage(){
cat <<'EOF'
VPS 体检 v4.0 —— 服务器质量评分 + 国内经此机访问海外的体验评分

用法:
  bash vpstest.sh [选项] [ct|cu|cm]

运营商（可选，标出你在国内用的那家）:
  ct 电信   cu 联通   cm 移动          也可写成 -i ct / --isp ct

选项:
  -i, --isp ISP        你在国内用的运营商：ct / cu / cm
  -d, --disk-dir DIR   硬盘测试目录（默认 /root；须在真实磁盘上，空闲 ≥600MB）
  -t, --threads N      带宽测试并发线程数（默认 4，范围 1–16）
      --no-install     不自动安装依赖（缺什么就跳过或降级对应测试）
      --skip-cpu       跳过 CPU 测试
      --skip-disk      跳过硬盘测试
      --skip-net       跳过海外出口测试（带宽 / 延迟 / OpenAI）
      --skip-route     跳过回国路由测试
      --no-color       不输出颜色
  -h, --help           显示本帮助
  -v, --version        显示版本

测试内容:
  1 硬件与超售  满载 CPU steal、单核/多核 sysbench、多核扩展效率、
                硬盘顺序写 (dd) + 4K 随机读写 IOPS (fio)
  2 海外出口    出口 IP/地区/IPv6、OpenAI API 可用性、到常用海外站点的
                TCP 延迟、多线程下载带宽
  3 回国线路    nexttrace 到国内三网 9 个节点，识别 CN2 GIA/GT、163、
                9929、10099、4837、CMI、CMNET，ping 测延迟和丢包
  4 评分        【A】服务器本身质量 /100
                【B】国内经此机访问海外的体验，三网分别给分 /100

耗时与流量:
  全部测试约 5–10 分钟。带宽测试最多消耗约 线程数×150MB 流量
  （默认 4 线程 ≈ 600MB）。按流量计费的机器可用 -t 1 或 --skip-net。

示例:
  bash vpstest.sh                  全部测试
  bash vpstest.sh ct               全部测试，并标出电信
  bash vpstest.sh -i cu -t 8       联通用户，带宽用 8 线程测
  bash vpstest.sh --skip-route     只看服务器本身质量
  bash vpstest.sh -d /data         测 /data 所在的磁盘

说明:
  * 需要 root（安装依赖；nexttrace 需要原始套接字）。
  * nexttrace 从其 GitHub 官方 Release 下载二进制，不执行远程安装脚本。
  * 【B】只测了回程（服务器→国内），没测去程和防火墙干扰，是估算值；
    请在北京时间 20:00–23:00 晚高峰再跑一次对比。
EOF
}

die(){ echo "错误: $*" >&2; exit 1; }
have(){ command -v "$1" >/dev/null 2>&1; }

# ---------------- 参数 ----------------
MY=""; DISK_DIR=/root; BW_THREADS=4; DO_INSTALL=1
DO_CPU=1; DO_DISK=1; DO_NET=1; DO_ROUTE=1; COLOR=1
while [ $# -gt 0 ]; do
  case $1 in
    -h|--help)      usage; exit 0;;
    -v|--version)   echo "vpstest $VERSION"; exit 0;;
    -i|--isp)       [ $# -ge 2 ] || die "$1 需要参数"; MY=$2; shift;;
    --isp=*)        MY=${1#*=};;
    -d|--disk-dir)  [ $# -ge 2 ] || die "$1 需要参数"; DISK_DIR=$2; shift;;
    --disk-dir=*)   DISK_DIR=${1#*=};;
    -t|--threads)   [ $# -ge 2 ] || die "$1 需要参数"; BW_THREADS=$2; shift;;
    --threads=*)    BW_THREADS=${1#*=};;
    --no-install)   DO_INSTALL=0;;
    --skip-cpu)     DO_CPU=0;;
    --skip-disk)    DO_DISK=0;;
    --skip-net)     DO_NET=0;;
    --skip-route)   DO_ROUTE=0;;
    --no-color)     COLOR=0;;
    ct|cu|cm)       MY=$1;;
    *)              die "未知参数: $1（用 -h 查看帮助）";;
  esac
  shift
done
case $MY in ""|ct|cu|cm) ;; *) die "运营商只能是 ct / cu / cm";; esac
[[ $BW_THREADS =~ ^[0-9]+$ ]] && [ "$BW_THREADS" -ge 1 ] && [ "$BW_THREADS" -le 16 ] || die "-t 需为 1–16 的整数"
[ "${BASH_VERSINFO[0]}" -ge 4 ] || die "需要 bash 4 及以上"
[ "$(id -u)" -eq 0 ] || die "请用 root 运行（sudo bash $0）"

if [ "$COLOR" -eq 1 ] && [ -t 1 ]; then
  R='\033[31m'; G='\033[32m'; Y='\033[33m'; B='\033[36m'; N='\033[0m'
else
  R=''; G=''; Y=''; B=''; N=''
fi

# ---------------- 工具函数 ----------------
TMPD=$(mktemp -d /tmp/vpstest.XXXXXX) || die "无法创建临时目录"
DISK_FILE=""
cleanup(){ [ -n "$DISK_FILE" ] && rm -f "$DISK_FILE"; rm -rf "$TMPD"; }
trap cleanup EXIT
trap 'echo; echo "已中断"; kill $(jobs -p) 2>/dev/null; exit 130' INT TERM

hr(){ echo -e "\n${Y}==== $1 ====${N}"; }
grade(){ awk -v s="$1" 'BEGIN{if(s>=85)print "优秀";else if(s>=70)print "良好";else if(s>=55)print "一般";else print "较差"}'; }
bar(){ local i n=$1 s=""; ((n>100)) && n=100; ((n<0)) && n=0
  for((i=0;i<n/5;i++)); do s+="■"; done; for((;i<20;i++)); do s+="□"; done; echo "$s"; }
NOTES=(); note(){ NOTES+=("$1"); }
A_GOT=0; A_MAX=0; A_DETAIL=""
addA(){ A_GOT=$((A_GOT+$2)); A_MAX=$((A_MAX+$3)); A_DETAIL+="$1 $2/$3 · "; }
skipA(){ A_DETAIL+="$1 跳过 · "; }

install_pkgs(){
  local pm
  if have apt-get; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq >/dev/null 2>&1
    apt-get install -y -qq sysbench fio curl iputils-ping procps >/dev/null 2>&1
  elif have dnf || have yum; then
    pm=$(command -v dnf || command -v yum)
    "$pm" install -y -q epel-release >/dev/null 2>&1
    "$pm" install -y -q sysbench fio curl iputils procps-ng >/dev/null 2>&1
  elif have apk; then
    apk add -q sysbench fio curl iputils procps >/dev/null 2>&1
  fi
}

install_nexttrace(){
  local arch tmp=/usr/local/bin/.nexttrace.dl
  case $(uname -m) in
    x86_64|amd64) arch=amd64;; aarch64|arm64) arch=arm64;; *) return 1;;
  esac
  mkdir -p /usr/local/bin
  if curl -fsSL --max-time 90 -o "$tmp" \
       "https://github.com/nxtrace/NTrace-core/releases/latest/download/nexttrace_linux_${arch}" \
     && [ "$(head -c 4 "$tmp" | tail -c 3)" = "ELF" ]; then
    chmod +x "$tmp" && mv -f "$tmp" /usr/local/bin/nexttrace && return 0
  fi
  rm -f "$tmp"; return 1
}

# ---------------- 准备 ----------------
hr "准备"
if [ "$DO_INSTALL" -eq 1 ]; then
  echo "安装依赖（sysbench fio curl ping vmstat）..."
  install_pkgs
  if [ "$DO_ROUTE" -eq 1 ] && ! have nexttrace; then
    echo "下载 nexttrace（GitHub 官方 Release 二进制）..."
    install_nexttrace || echo -e "${Y}nexttrace 下载失败，回国线路将跳过${N}"
  fi
fi
have curl || die "缺少 curl，请先安装"
MISSING=""
for c in sysbench fio vmstat ping nexttrace; do have "$c" || MISSING+="$c "; done
if [ -n "$MISSING" ]; then echo -e "${Y}未找到: ${MISSING}（对应项目会跳过或降级）${N}"; else echo "依赖齐全"; fi

# ---------------- 1. 硬件 ----------------
hr "1/4 硬件与超售"
VIRT=$(systemd-detect-virt 2>/dev/null); VIRT=${VIRT:-未知}
[ -e /proc/user_beancounters ] && VIRT=openvz
[ "$VIRT" = none ] && VIRT="none(物理机)"
IS_CT=0
case $VIRT in openvz|lxc|lxc-libvirt|docker|podman|systemd-nspawn|rkt|wsl) IS_CT=1;; esac
NPROC=$(nproc 2>/dev/null || echo 1)
CPU_MODEL=$(grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2 | xargs)
[ -n "$CPU_MODEL" ] || CPU_MODEL=$(lscpu 2>/dev/null | awk -F: '/Model name/{print $2; exit}' | xargs)
MEM=$(free -h 2>/dev/null | awk 'NR==2{print $2}')
echo "虚拟化: ${VIRT} | CPU: ${CPU_MODEL:-未知} × ${NPROC}核 | 内存: ${MEM:-未知}"

# --- CPU ---
if [ "$DO_CPU" -eq 0 ] || ! have sysbench; then
  [ "$DO_CPU" -eq 0 ] && echo "CPU: 已跳过" || echo -e "CPU: ${Y}缺少 sysbench，跳过${N}"
  skipA "CPU超售" ; skipA "CPU性能"
else
  echo "CPU 满载 20 秒（同时采集 steal），随后单核 10 秒..."
  sysbench cpu --threads="$NPROC" --time=20 run > "$TMPD/sb_multi" 2>&1 &
  SBPID=$!
  if have vmstat; then
    STEAL=$(vmstat 1 21 | awk 'NR==2{for(i=1;i<=NF;i++) if($i=="st") c=i}
                               NR>3&&c{s+=$c;n++} END{if(n) printf "%.1f", s/n; else print "NA"}')
  else sleep 21; STEAL=NA; fi
  STEAL=${STEAL:-NA}
  wait "$SBPID"
  MC=$(awk '/events per second/{printf "%.0f",$4}' "$TMPD/sb_multi"); MC=${MC:-0}
  SC=$(sysbench cpu --threads=1 --time=10 run 2>/dev/null | awk '/events per second/{printf "%.0f",$4}'); SC=${SC:-0}

  if [ "$IS_CT" -eq 1 ] || [ "$STEAL" = NA ]; then
    STEAL_TXT="无法测量"; addA "CPU超售" 12 25
    if [ "$IS_CT" -eq 1 ]; then note "${VIRT} 属于容器虚拟化，看不到 steal，超售程度未知（此项按中性 12/25 计）"
    else note "没有 vmstat，steal 未测（此项按中性 12/25 计）"; fi
  else
    STEAL_TXT="${STEAL}%"
    addA "CPU超售" "$(awk -v x="$STEAL" 'BEGIN{print (x<3)?25:((x<10)?20:((x<20)?14:((x<30)?10:5)))}')" 25
    awk -v x="$STEAL" 'BEGIN{exit !(x>=10)}' && note "满载 steal ${STEAL}% 偏高：宿主机在跟邻居抢 CPU，超售明显"
  fi

  S_SC=$(awk -v x="$SC" 'BEGIN{print (x>=1000)?10:((x>=800)?8:((x>=600)?6:((x>0)?3:0)))}')
  if [ "$NPROC" -gt 1 ] && [ "$SC" -gt 0 ]; then
    EFF=$(awk -v m="$MC" -v s="$SC" -v n="$NPROC" 'BEGIN{printf "%.0f", m*100/(s*n)}')
    S_EFF=$(awk -v e="$EFF" 'BEGIN{print (e>=80)?5:((e>=60)?4:((e>=45)?3:((e>=30)?2:1)))}')
    EFF_TXT="${EFF}%"
    [ "$EFF" -lt 45 ] && note "多核扩展效率仅 ${EFF}%：标称核数可能被限速或严重争抢"
  else S_EFF=5; EFF_TXT="单核机不适用"; fi
  addA "CPU性能" $((S_SC+S_EFF)) 15
  echo "满载 steal: ${STEAL_TXT}  单核: ${SC} ev/s  多核: ${MC} ev/s  多核扩展效率: ${EFF_TXT}"
  echo "  （扩展效率 = 多核 ÷ 单核×核数；超线程 vCPU 约 55–65% 属正常）"
fi

# --- 硬盘 ---
SEQ=0; RIOPS=""; WIOPS=""
disk_test(){
  local dir=$DISK_DIR fs avail out eng
  [ -d "$dir" ] || { echo -e "硬盘: ${Y}目录 $dir 不存在，跳过${N}"; return 1; }
  fs=$(df -PT "$dir" 2>/dev/null | awk 'NR==2{print $2}')
  if [[ ${fs:-} =~ ^(tmpfs|ramfs)$ ]]; then
    echo -e "硬盘: ${Y}$dir 在内存盘 ($fs) 上，改测 /var/tmp${N}"; dir=/var/tmp
    fs=$(df -PT "$dir" 2>/dev/null | awk 'NR==2{print $2}')
    [[ ${fs:-} =~ ^(tmpfs|ramfs)$ ]] && { echo "硬盘: 找不到真实磁盘目录，请用 -d 指定，跳过"; return 1; }
  fi
  avail=$(df -Pk "$dir" 2>/dev/null | awk 'NR==2{print $4}')
  [ "${avail:-0}" -ge 614400 ] || { echo "硬盘: $dir 剩余空间不足 600MB，跳过"; return 1; }
  DISK_FILE="$dir/.vpstest_$$.tmp"
  echo "硬盘测试目录: $dir（${fs:-未知}），顺序写 512MB + 4K 随机 15 秒..."
  out=$(dd if=/dev/zero of="$DISK_FILE" bs=1M count=512 oflag=direct 2>&1) \
    || out=$(dd if=/dev/zero of="$DISK_FILE" bs=1M count=512 conv=fdatasync 2>&1)
  rm -f "$DISK_FILE"
  SEQ=$(awk '/\/s/{u=$NF; v=$(NF-1)} END{if(u==""){print 0; exit}
             if(u~/^G/)v*=1000; else if(u~/^k/)v/=1000; else if(u~/^B/)v/=1e6; printf "%.0f", v}' <<<"$out")
  if have fio; then
    for eng in libaio posixaio; do
      out=$(fio --name=vpstest --filename="$DISK_FILE" --size=256M --direct=1 --rw=randrw --rwmixread=50 \
              --bs=4k --ioengine="$eng" --iodepth=32 --runtime=15 --time_based --group_reporting \
              --output-format=terse --terse-version=3 2>/dev/null | tail -1)
      [ "$(awk -F';' '{print NF}' <<<"$out")" -gt 50 ] && break
      out=""
    done
    rm -f "$DISK_FILE"
    if [ -n "$out" ]; then
      RIOPS=$(awk -F';' '{printf "%.0f", $8}' <<<"$out")
      WIOPS=$(awk -F';' '{printf "%.0f", $49}' <<<"$out")
    fi
  fi
  return 0
}
if [ "$DO_DISK" -eq 0 ]; then
  echo "硬盘: 已跳过"; skipA "硬盘"
elif disk_test; then
  SEQ_TXT=$([ "$SEQ" -gt 0 ] && echo "${SEQ} MB/s" || echo "测量失败")
  if [ -n "$RIOPS" ]; then
    TIOPS=$((RIOPS+WIOPS))
    S1=$(awk -v x="$SEQ"   'BEGIN{print (x>=1000)?7:((x>=500)?6:((x>=200)?5:((x>=100)?3:((x>0)?1:0))))}')
    S2=$(awk -v x="$TIOPS" 'BEGIN{print (x>=50000)?8:((x>=20000)?7:((x>=10000)?6:((x>=5000)?4:((x>=1000)?2:1))))}')
    addA "硬盘" $((S1+S2)) 15
    echo "顺序写: ${SEQ_TXT}  4K 随机 (QD32 读写各半): 读 ${RIOPS} / 写 ${WIOPS} IOPS"
    [ "$TIOPS" -lt 5000 ] && note "4K 随机 IOPS 只有 ${TIOPS}：硬盘可能被限速或是 HDD/超售存储，跑数据库/面板会卡"
  elif [ "$SEQ" -gt 0 ]; then
    addA "硬盘" "$(awk -v x="$SEQ" 'BEGIN{print (x>=500)?15:((x>=200)?12:((x>=100)?8:4))}')" 15
    echo "顺序写: ${SEQ_TXT}  4K 随机: 未测"
    note "未能运行 fio，只测了顺序写，4K 随机性能未知"
  else
    echo -e "硬盘: ${R}测试失败${N}"; skipA "硬盘"
  fi
else
  skipA "硬盘"
fi

# ---------------- 2. 海外出口 ----------------
hr "2/4 海外出口"
NET_OK=0; S_AI=0; S_EXIT=0; CC=""
if [ "$DO_NET" -eq 0 ]; then
  echo "已跳过"; skipA "出口带宽"; skipA "海外延迟"
else
  NET_OK=1
  J=$(curl -s4 --max-time 8 https://ipinfo.io/json 2>/dev/null)
  jget(){ sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" <<<"$J" | head -1; }
  IP4=$(jget ip); CC=$(jget country); CITY=$(jget city); ORG=$(jget org)
  IP6=$(curl -s6 --max-time 5 https://api64.ipify.org 2>/dev/null); [[ $IP6 == *:* ]] || IP6="无"
  echo "出口 IPv4: ${IP4:-获取失败} | 地区: ${CC:-未知} ${CITY} | ${ORG:-未知} | IPv6: ${IP6}"

  # OpenAI：401 + JSON 错误 = 能连通且地区放行；unsupported_country = 地区不支持；403 HTML = 被拦截
  OAI_CODE=$(curl -s4 --max-time 10 -o "$TMPD/oai" -w '%{http_code}' https://api.openai.com/v1/models 2>/dev/null)
  OAI_BODY=$(head -c 3000 "$TMPD/oai" 2>/dev/null)
  OAI_LOC=$(curl -s4 --max-time 8 https://chatgpt.com/cdn-cgi/trace 2>/dev/null | awk -F= '/^loc=/{print $2}')
  if grep -q unsupported_country <<<"$OAI_BODY"; then
    S_AI=0; echo -e "OpenAI/Codex: ${R}地区不支持${N}（OpenAI 识别为 ${OAI_LOC:-未知}）"
  elif [ "$OAI_CODE" = 401 ] && grep -q '"error"' <<<"$OAI_BODY"; then
    S_AI=20; echo -e "OpenAI/Codex: ${G}可访问${N}（OpenAI 识别为 ${OAI_LOC:-未知}）"
  elif [ "$OAI_CODE" = 403 ]; then
    S_AI=0; echo -e "OpenAI/Codex: ${R}被拦截 (HTTP 403)${N}，可能是地区限制或机房 IP 被风控"
  elif [ "${OAI_CODE:-000}" = 000 ]; then
    S_AI=0; echo -e "OpenAI/Codex: ${R}连接失败${N}"
  else
    S_AI=10; echo -e "OpenAI/Codex: ${Y}状态不确定 (HTTP ${OAI_CODE})${N}"
  fi

  LATS=()
  for h in api.openai.com api.x.ai www.google.com github.com; do
    best=0
    for _ in 1 2 3; do
      r=$(curl -s4 -o /dev/null --max-time 6 -w '%{time_namelookup} %{time_connect}' "https://$h/" 2>/dev/null)
      ms=$(awk '{d=($2-$1)*1000; printf "%d", (d>0)?((d<1)?1:int(d+0.5)):0}' <<<"${r:-0 0}")
      if [ "$ms" -gt 0 ] && { [ "$best" -eq 0 ] || [ "$ms" -lt "$best" ]; }; then best=$ms; fi
    done
    if [ "$best" -gt 0 ]; then echo "  TCP延迟 $h: ${best}ms"; LATS+=("$best")
    else echo -e "  TCP延迟 $h: ${R}连接失败${N}"; fi
  done
  if [ ${#LATS[@]} -gt 0 ]; then
    LAT=$(printf '%s\n' "${LATS[@]}" | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}')
  else LAT=999; fi

  bw_one(){   # 对一个 URL 开 N 个并发下载 10 秒，输出 "HTTP码 总Mbps"
    local u=$1 i d; d=$(mktemp -d "$TMPD/bw.XXXX")
    for ((i=0;i<BW_THREADS;i++)); do
      curl -s4 -o /dev/null --max-time 10 -w '%{http_code} %{speed_download}\n' "$u" > "$d/$i" 2>/dev/null &
    done
    wait
    cat "$d"/* | awk '{if($1~/^2/) ok=$1; s+=$2} END{if(ok) printf "%s %.0f\n", ok, s*8/1e6; else print "失败 0"}'
  }
  echo "  下载测速（${BW_THREADS} 线程，每源 10 秒，取 2 个成功源中的最高值）"
  BW=0; OKN=0
  for u in 'https://speed.cloudflare.com/__down?bytes=50000000' 'http://cachefly.cachefly.net/100mb.test' \
           'https://proof.ovh.net/files/100Mb.dat' 'http://speedtest.tele2.net/100MB.zip'; do
    read -r code mb < <(bw_one "$u")
    echo "  测速 $(cut -d/ -f3 <<<"$u"): HTTP ${code}  ${mb} Mbps"
    if [ "$code" != 失败 ] && [ "$mb" -gt 0 ]; then
      OKN=$((OKN+1)); [ "$mb" -gt "$BW" ] && BW=$mb
    fi
    [ "$OKN" -ge 2 ] && break
  done
  echo "海外下载带宽(取最高): ${BW} Mbps | 海外延迟(中位数): ${LAT}ms"
  echo "  （延迟测的是到这些服务最近的 CDN 节点；带宽为下载方向，未测上传）"
  addA "出口带宽" "$(awk -v x="$BW"  'BEGIN{print (x>=500)?25:((x>=200)?20:((x>=100)?15:((x>=50)?10:((x>0)?5:0))))}')" 25
  addA "海外延迟" "$(awk -v x="$LAT" 'BEGIN{print (x<20)?20:((x<60)?16:((x<120)?12:((x<200)?8:4)))}')" 20
  S_EXIT=$(awk -v b="$BW" -v l="$LAT" 'BEGIN{print (b>=100&&l<60)?10:((b>=30&&l<150)?6:3)}')
fi

# ---------------- 3. 回程 ----------------
hr "3/4 回国线路（本机 → 国内三网，即你访问时的回程）"
names=(北京电信 上海电信 广州电信 北京联通 上海联通 广州联通 北京移动 上海移动 广州移动)
isp=(ct ct ct cu cu cu cm cm cm)
ips=(219.141.140.10 202.96.209.133 58.60.188.222 202.106.195.68 210.22.97.1 210.21.196.6 221.179.155.161 211.136.112.200 120.196.165.24)
declare -A CN=([ct]=电信 [cu]=联通 [cm]=移动) SUM=([ct]=0 [cu]=0 [cm]=0) CNT=([ct]=0 [cu]=0 [cm]=0) LBL=([ct]="" [cu]="" [cm]="")
LOG=/root/vpstest_route.log
PB='(^|[^0-9.])'     # IP 前缀左边界，避免 159.43. 之类误匹配
EB='([^0-9]|$)'      # ASN 右边界
has(){ grep -qE "$2" "$1"; }
classify(){   # 只按骨干网的 IP 段判断（终点省网的 AS4134/AS4837 不参与，避免把 GIA 误判成 GT）
  local f=$1 cn2=0 b163=0 cmi=0 cmnet=0 u9929=0 cug=0 u4837=0
  has "$f" "${PB}59\\.43\\.|AS4809${EB}"                         && cn2=1
  has "$f" "${PB}202\\.97\\."                                    && b163=1
  has "$f" "${PB}223\\.12[01]\\.|AS58453${EB}|AS58807${EB}"      && cmi=1
  has "$f" "${PB}221\\.183\\.|${PB}111\\.24\\."                  && cmnet=1
  has "$f" "${PB}218\\.105\\.|${PB}210\\.51\\.|AS9929${EB}"      && u9929=1
  has "$f" "AS10099${EB}"                                        && cug=1
  has "$f" "${PB}219\\.158\\."                                   && u4837=1
  RL="未识别"; RS=25
  case $2 in
    ct) if ((cn2&&!b163)); then RL="CN2 GIA(精品)"; RS=50
        elif ((cn2)); then RL="CN2 GT(一般)"; RS=30
        elif ((b163)); then RL="163(普通)"; RS=10
        elif ((u4837||u9929||cmi)); then RL="绕外网跨网(差)"; RS=10; fi;;
    cu) if ((u9929)); then RL="9929(精品)"; RS=50
        elif ((cug)); then RL="10099(精品)"; RS=50
        elif ((b163||cn2||cmi)); then RL="绕外网跨网(差)"; RS=10
        elif ((u4837)); then RL="4837(一般)"; RS=30; fi;;
    cm) if ((cmi)); then RL="CMI(好)"; RS=50
        elif ((b163||cn2||u4837||u9929)); then RL="绕外网跨网(差)"; RS=10
        elif ((cmnet)); then RL="CMNET(一般)"; RS=30; fi;;
  esac
}
ROUTE_OK=0
if [ "$DO_ROUTE" -eq 0 ]; then
  echo "已跳过"
elif ! have nexttrace; then
  echo -e "${Y}缺少 nexttrace，跳过${N}"
else
  : > "$LOG"
  echo "每个节点约 10–60 秒，请稍候..."
  for i in "${!ips[@]}"; do
    ip=${ips[$i]}; k=${isp[$i]}; t="$TMPD/rt_$i.txt"
    printf "%s  %-16s " "${names[$i]}" "$ip"
    nexttrace -q 1 -m 30 "$ip" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' > "$t"
    { echo "### ${names[$i]} $ip"; cat "$t"; echo; } >> "$LOG"
    classify "$t" "$k"
    P=$(ping -c 10 -i 0.3 -W 1 "$ip" 2>/dev/null)
    LOSS=$(grep -oE '[0-9.]+% packet loss' <<<"$P" | grep -oE '^[0-9.]+'); LOSS=${LOSS:-100}
    AVG=$(awk -F/ '/^rtt|^round-trip/{printf "%.0f", $5}' <<<"$P")
    REACH=$(awk -v ip="$ip" '$1~/^[0-9]+$/{for(i=2;i<=NF;i++) if($i==ip) f=1} END{print f+0}' "$t")
    grep -q "Destination Reached" "$t" && REACH=1
    [ "${LOSS%.*}" -lt 100 ] && REACH=1
    if [ "$RS" -eq 25 ] && [ "$REACH" -eq 0 ]; then echo "未到达终点且看不到骨干跳点，不计分"; continue; fi
    if [ -n "$AVG" ]; then MS=$AVG
    elif [ "$REACH" -eq 1 ]; then MS=$(grep -oE '[0-9.]+ ?ms' "$t" | tail -1 | grep -oE '^[0-9.]+' | awk '{printf "%.0f",$1}')
    else MS=""; fi
    if [ -n "$MS" ]; then LS=$(awk -v m="$MS" 'BEGIN{print (m<40)?15:((m<70)?12:((m<120)?8:4))}')
    else MS="-"; LS=8; fi
    if ! have ping; then PS=2; ltxt="未测丢包(无ping)"
    elif [ "${LOSS%.*}" -ge 100 ]; then PS=2; ltxt="ICMP不通(丢包按中性分)"
    else PS=$(awk -v l="$LOSS" 'BEGIN{print (l==0)?5:((l<=2)?4:((l<=5)?3:((l<=10)?2:0)))}'); ltxt="丢包${LOSS}%"; fi
    SUM[$k]=$(( ${SUM[$k]} + RS + LS + PS )); CNT[$k]=$(( ${CNT[$k]} + 1 )); LBL[$k]+="${RL}"$'\n'
    case $RS in 50) c=$G;; 30) c=$Y;; 10) c=$R;; *) c=$N;; esac
    echo -e "延迟 ${MS}ms  ${ltxt}  ${c}${RL}${N}"
  done
  ROUTE_OK=1
fi

# ---------------- 4. 评分 ----------------
hr "4/4 评分结果"
if [ "$A_MAX" -gt 0 ]; then
  A_SCORE=$(( (A_GOT*100 + A_MAX/2) / A_MAX ))
  echo -e "${B}【A】服务器本身质量  ${A_SCORE}/100  $(bar "$A_SCORE")  $(grade "$A_SCORE")${N}"
  echo "    ${A_DETAIL% · }"
  if [ "$A_MAX" -lt 50 ]; then echo -e "    ${Y}（测试项太少，已折算到 100 分，但参考意义有限）${N}"
  elif [ "$A_MAX" -lt 100 ]; then echo "    （有项目未测，已按已测项目折算到 100 分）"; fi
else
  echo -e "${B}【A】服务器本身质量  无数据${N}"
fi
echo
echo -e "${B}【B】国内经此机访问海外的体验（只看你在国内用的那家）${N}"
uniq_lbl(){ printf '%s' "$1" | sort | uniq -c | awk '{c=$1; $1=""; sub(/^ /,""); printf "%s×%d ", $0, c}'; }
if [ "$ROUTE_OK" -eq 0 ]; then
  echo "    回国线路未测，无法评估"
else
  for k in ct cu cm; do
    mark=""; [ "$MY" = "$k" ] && mark="  ★你的运营商"
    if [ "${CNT[$k]}" -eq 0 ]; then echo "    ${CN[$k]}：无有效数据${mark}"; continue; fi
    base=$(( ${SUM[$k]} / ${CNT[$k]} ))
    if [ "$NET_OK" -eq 1 ]; then
      tot=$(( base + S_AI + S_EXIT )); detail="回国线路 ${base}/70 · AI可用 ${S_AI}/20 · 出口 ${S_EXIT}/10"
    else
      tot=$(( (base*100 + 35) / 70 )); detail="回国线路 ${base}/70（出口未测，已折算）"
    fi
    echo -e "    ${CN[$k]}  ${tot}/100  $(bar "$tot")  $(grade "$tot")${mark}"
    echo "         ${detail} · 线路: $(uniq_lbl "${LBL[$k]}")"
  done
fi
echo
echo "解读："
[ "$NET_OK" -eq 1 ] && [ "$S_AI" -eq 0 ] && \
  echo -e "  ${R}• 出口地区为 ${CC:-未知}，OpenAI/Codex 不可用；加美/日出口（如 WARP）可补回这 20 分${N}"
for n in "${NOTES[@]+"${NOTES[@]}"}"; do echo -e "  ${Y}• ${n}${N}"; done
echo "  • 85+ 优秀 / 70–84 良好 / 55–69 一般 / <55 较差"
echo "  • 【B】只测了回程，没测去程和防火墙干扰，是估算值；以国内晚高峰实际使用为准"
echo "  • 请在北京时间 20:00–23:00 再跑一次对比"
[ "$ROUTE_OK" -eq 1 ] && echo "  • 完整路由：$LOG"
exit 0
