#!/bin/sh
# XKeen UI installer for Keenetic/Netcraze with Entware.

OPT=/opt
PATH="$OPT/sbin:$OPT/bin:$PATH"
export PATH
BIN_DIR="$OPT/sbin"
INIT_DIR="$OPT/etc/init.d"
BIN="$BIN_DIR/xkeen-ui"
INIT="$INIT_DIR/S99xkeen-ui"
LOCK="$OPT/.xkeen-ui-setup.lock"
REPOSITORY=DerNurLor/Xkeen-UI
RELEASES="https://github.com/$REPOSITORY/releases"
API="https://api.github.com/repos/$REPOSITORY/releases"

action=
channel=stable
local_package=0
confirmed=0
locked=0
work=
init_work=
transaction=0
was_running=0
binary_changed=0
init_changed=0
had_binary=0
had_init=0
default_port=1000

say() { printf '%s\n' "$*"; }
die() { printf 'Ошибка: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
XKeen UI — установка и обслуживание панели

  sh setup.sh                         Интерактивное меню (стабильная версия)
  sh setup.sh beta                    Интерактивное меню (бета-версия)
  sh setup.sh install|update [beta]   Установка, переустановка или обновление
  sh setup.sh install|update --local  Пакет /opt/tmp/xkeen-ui-<архитектура>
  sh setup.sh uninstall [--yes]       Удаление панели с сохранением настроек
  sh setup.sh status                 Статус панели
EOF
}

require() {
  command -v "$1" >/dev/null 2>&1 || die "Не найдена команда $1."
}

running() {
  pidof xkeen-ui >/dev/null 2>&1
}

wait_stopped() {
  stop_tries=0
  until ! running; do
    [ "$stop_tries" -lt 6 ] || return 1
    stop_tries=$((stop_tries + 1))
    sleep 1
  done
}

stop_panel() {
  running || return 0
  if [ -x "$INIT" ]; then
    "$INIT" stop || :
  fi
  if running; then
    # Covers a legacy or missing init script without killing Xray or Mihomo.
    for panel_pid in $(pidof xkeen-ui); do
      kill -TERM "$panel_pid" 2>/dev/null || :
    done
  fi
  wait_stopped
}

restore_previous() {
  say 'Возвращаем предыдущую установку XKeen UI…' >&2
  if [ "$binary_changed" -eq 1 ] || [ "$init_changed" -eq 1 ]; then
    stop_panel || return 1
  fi
  if [ "$binary_changed" -eq 1 ]; then
    if [ "$had_binary" -eq 1 ]; then
      cp -p "$work/binary.before" "$work/binary.restore" &&
        mv -f "$work/binary.restore" "$BIN" || return 1
    else
      rm -f "$BIN" || return 1
    fi
  fi
  if [ "$init_changed" -eq 1 ]; then
    if [ "$had_init" -eq 1 ]; then
      cp -p "$init_work/init.before" "$init_work/init.restore" &&
        mv -f "$init_work/init.restore" "$INIT" || return 1
    else
      rm -f "$INIT" || return 1
    fi
  fi
  if [ "$was_running" -eq 1 ] && ! running; then
    if [ -x "$INIT" ]; then
      "$INIT" start || return 1
    else
      # Repair a previously unmanaged installation without making init changes persistent.
      create_init "$init_work/start.previous" || return 1
      "$init_work/start.previous" start || return 1
    fi
    prior_tries=0
    until running; do
      [ "$prior_tries" -lt 6 ] || return 1
      prior_tries=$((prior_tries + 1))
      sleep 1
    done
  fi
  say 'Предыдущая установка восстановлена.' >&2
}

finish() {
  finish_rc=$1
  trap - 0
  trap ':' HUP INT TERM
  if [ "$transaction" -eq 1 ] && ! restore_previous; then
    printf 'Автоматический откат не завершён. Резервные копии: %s и %s\n' "$work" "$init_work" >&2
    work=
    init_work=
    finish_rc=1
  fi
  # Only directories allocated by mktemp are removed here.
  [ -z "$work" ] || rm -rf "$work"
  [ -z "$init_work" ] || rm -rf "$init_work"
  [ "$locked" -eq 0 ] || rmdir "$LOCK"
  exit "$finish_rc"
}

prepare_transaction() {
  [ "$(id -u)" -eq 0 ] || die 'Запустите установщик от root.'
  [ -d "$OPT" ] && [ -f "$INIT_DIR/rc.func" ] ||
    die 'Entware не найден: отсутствует /opt/etc/init.d/rc.func.'
  require pidof
  require mktemp
  mkdir "$LOCK" 2>/dev/null || die "Другая операция уже идёт или осталась блокировка $LOCK."
  locked=1
  trap 'finish "$?"' 0
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir -p "$BIN_DIR" || die 'Не удалось подготовить каталог бинарника.'
  work=$(mktemp -d "$BIN_DIR/.xkeen-ui-setup.XXXXXX") || die 'Не удалось создать временный каталог.'
  init_work=$(mktemp -d "$INIT_DIR/.xkeen-ui-setup.XXXXXX") || die 'Не удалось создать временный каталог init.'
  # Replacing a symlink would change the semantics of a custom installation.
  [ ! -L "$BIN" ] && [ ! -L "$INIT" ] || die 'Сначала проверьте символическую ссылку на бинарник или init-скрипт.'
  if [ -e "$BIN" ]; then
    [ -f "$BIN" ] && cp -p "$BIN" "$work/binary.before" || die 'Не удалось сохранить прежний бинарник.'
    had_binary=1
  fi
  if [ -e "$INIT" ]; then
    [ -f "$INIT" ] && cp -p "$INIT" "$init_work/init.before" || die 'Не удалось сохранить init-скрипт.'
    had_init=1
  fi
}

get_arch() {
  require opkg
  architecture_list=$(opkg print-architecture) || die 'opkg не смог определить архитектуру Entware.'
  case "$architecture_list" in
    *aarch64*) ARCH=arm64-v8a ;;
    *mipsel*)  ARCH=mips32le ;;
    *mips*)    ARCH=mips32 ;;
    *) die 'Архитектура Entware не поддерживается.' ;;
  esac
}

download() {
  curl -fsSL --connect-timeout 8 --max-time 180 --retry 2 -o "$2" "$1"
}

beta_url() {
  require jq
  release_page=1
  while [ "$release_page" -le 3 ]; do
    download "$API?per_page=30&page=$release_page" "$work/releases.json" ||
      die 'Не удалось получить список релизов GitHub.'
    if tag=$(jq -er '[.[] | select(.prerelease == true and .draft == false) | .tag_name] | first | select(type == "string" and length > 0) | @uri' "$work/releases.json"); then
      download_url="$RELEASES/download/$tag"
      return 0
    fi
    page_size=$(jq -er 'if type == "array" then length else error("invalid release list") end' "$work/releases.json") ||
      die 'GitHub вернул некорректный список релизов.'
    [ "$page_size" -eq 30 ] || break
    release_page=$((release_page + 1))
  done
  die 'Бета-релиз не найден среди последних 90 релизов.'
}

check_checksum() {
  require sha256sum
  digest=$(awk 'NR == 1 {print $1}' "$1")
  case "$digest" in ''|*[!0-9a-fA-F]*) die 'Некорректная контрольная сумма пакета.' ;; esac
  [ "${#digest}" -eq 64 ] || die 'Некорректная длина SHA-256.'
  digest=$(printf '%s' "$digest" | tr '[:upper:]' '[:lower:]')
  actual=$(sha256sum "$work/candidate") || die 'Не удалось вычислить SHA-256.'
  [ "${actual%% *}" = "$digest" ] || die 'Контрольная сумма пакета не совпадает.'
  say 'Контрольная сумма SHA-256 совпадает.'
}

check_binary() {
  require od
  # EI_CLASS, EI_DATA, EI_VERSION, e_type and e_machine are in the ELF header.
  header=$(od -An -v -tu1 -N 20 "$work/candidate") || die 'Не удалось прочитать заголовок бинарника.'
  set -- $header
  [ "$#" -eq 20 ] && [ "$1:$2:$3:$4:$7" = 127:69:76:70:1 ] || die 'Пакет не является ELF-бинарником.'
  case "$ARCH:$5:$6:${17}:${18}:${19}:${20}" in
    arm64-v8a:2:1:[23]:0:183:0) elf_min=64 ;;
    mips32le:1:1:[23]:0:8:0|mips32:1:2:0:[23]:0:8) elf_min=52 ;;
    *) die "ELF-бинарник несовместим с архитектурой $ARCH." ;;
  esac
  binary_size=$(wc -c < "$work/candidate") || die 'Не удалось определить размер пакета.'
  [ "$binary_size" -gt "$elf_min" ] || die 'Файл бинарника неполный.'
  chmod 755 "$work/candidate" || die 'Не удалось установить права бинарника.'
}

stage_binary() {
  asset="xkeen-ui-$ARCH"
  local_file="$OPT/tmp/$asset"
  if [ "$local_package" -eq 1 ]; then
    [ -f "$local_file" ] || die "Локальный пакет не найден: $local_file."
    cp "$local_file" "$work/candidate" || die 'Не удалось скопировать локальный пакет.'
    if [ -f "$local_file.sha256" ]; then
      check_checksum "$local_file.sha256"
    else
      say 'Для локального пакета нет SHA-256; проверяем формат и архитектуру.'
    fi
  else
    download_url="$RELEASES/latest/download"
    [ "$channel" != beta ] || beta_url
    say "Загрузка $asset ($channel)…"
    download "$download_url/$asset" "$work/candidate" || die 'Не удалось загрузить бинарник.'
    http_code=$(curl -sSL --connect-timeout 8 --max-time 20 -w '%{http_code}' \
      -o "$work/checksum" "$download_url/$asset.sha256") || die 'Не удалось проверить наличие контрольной суммы.'
    case "$http_code" in
      200) check_checksum "$work/checksum" ;;
      404) say 'Релиз не публикует SHA-256; проверяем формат и архитектуру.' ;;
      *) die "Сервер контрольных сумм вернул HTTP $http_code." ;;
    esac
  fi
  check_binary
}

create_init() {
  cat > "$1" <<EOF || return 1
#!/bin/sh

ENABLED=yes
PROCS=xkeen-ui
ARGS="-p $default_port"
PREARGS=""
DESC="\$PROCS"
PATH=$OPT/sbin:$OPT/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

. $INIT_DIR/rc.func
EOF
  chmod 755 "$1"
}

stage_init() {
  if [ "$had_init" -eq 0 ]; then
    create_init "$init_work/candidate" || die 'Не удалось подготовить init-скрипт.'
  elif grep -q '^PROCS=/opt/sbin/xkeen-ui$' "$INIT"; then
    sed 's@^PROCS=/opt/sbin/xkeen-ui$@PROCS=xkeen-ui@' "$INIT" > "$init_work/candidate" &&
      chmod 755 "$init_work/candidate" || die 'Не удалось подготовить миграцию init-скрипта.'
  else
    [ -x "$INIT" ] || die "Нет права запуска $INIT."
  fi
}

panel_port() {
  # Only parse literal -p / --port in ARGS. Never source the installed init file.
  port=$(awk '/^[[:space:]]*ARGS=/{gsub(/["\047]/,""); sub(/^[[:space:]]*ARGS=/,""); for(i=1;i<=NF;i++) {
    if($i=="-p" || $i=="--port") {print $(i+1); exit}
    if($i ~ /^(-p|--port)=/) {sub(/^[^=]*=/,"",$i); print $i; exit}
    if($i ~ /^-p[0-9]+$/) {sub(/^-p/,"",$i); print $i; exit}
  }}' "$1")
  port=${port:-1000}
  case "$port" in *[!0-9]*) return 1 ;; esac
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || return 1
}

remember_running_panel() {
  running || return 0
  was_running=1
  if [ "$had_init" -eq 0 ]; then
    set -- $(pidof xkeen-ui)
    [ "$#" -eq 1 ] || die 'Найдено несколько экземпляров XKeen UI без init-скрипта.'
    proc_args=$(tr '\000' ' ' < "/proc/$1/cmdline") || die 'Не удалось прочитать параметры запущенной панели.'
    printf 'ARGS=%s\n' "$proc_args" > "$work/running-args" || die 'Не удалось сохранить параметры панели.'
    panel_port "$work/running-args" || die 'Не удалось определить порт запущенной панели.'
    default_port=$port
  fi
}

wait_healthy() {
  check_attempt=0
  while [ "$check_attempt" -lt 12 ]; do
    if running && curl --noproxy '*' -fsS --connect-timeout 1 --max-time 2 \
      -o "$work/http-body" "http://127.0.0.1:$port/" 2>/dev/null &&
      grep -qi 'XKeen UI' "$work/http-body"; then
      return 0
    fi
    check_attempt=$((check_attempt + 1))
    sleep 1
  done
  return 1
}

install_panel() {
  require curl
  get_arch
  prepare_transaction
  [ "$action" != update ] || [ "$had_binary" -eq 1 ] || die 'XKeen UI не установлен. Выберите установку.'

  stage_binary
  remember_running_panel
  stage_init
  init_to_check="$INIT"
  [ ! -f "$init_work/candidate" ] || init_to_check="$init_work/candidate"
  panel_port "$init_to_check" || die 'Порт панели в init-скрипте некорректен.'

  transaction=1
  stop_panel || die 'Предыдущая панель не остановилась.'
  # Renames are atomic: staging and destination are on the same filesystem.
  binary_changed=1
  mv -f "$work/candidate" "$BIN" || die 'Не удалось заменить бинарник.'
  if [ -f "$init_work/candidate" ]; then
    init_changed=1
    mv -f "$init_work/candidate" "$INIT" || die 'Не удалось заменить init-скрипт.'
  fi
  "$INIT" start || die "Панель не запустилась. Журнал: $OPT/var/log/xkeen-ui.log"
  wait_healthy || die "Панель не ответила на порту $port. Журнал: $OPT/var/log/xkeen-ui.log"
  transaction=0
  router_ip=$(ip -4 addr show br0 2>/dev/null | sed -n 's/.*inet \([0-9.]*\).*/\1/p' | head -n 1)
  say "XKeen UI запущен: http://${router_ip:-IP_роутера}:$port"
  say 'Настройки панели, подписки, плагины и конфигурации ядер сохранены.'
}

uninstall_panel() {
  if [ "$confirmed" -eq 0 ]; then
    printf 'Удалить исполняемый файл и автозапуск XKeen UI? Настройки сохранятся. [y/N]: '
    IFS= read -r answer 2>/dev/null </dev/tty || die 'Для удаления без терминала используйте uninstall --yes.'
    case "$answer" in [yY]) ;; *) say 'Удаление отменено.'; return 0 ;; esac
  fi
  prepare_transaction
  remember_running_panel
  transaction=1
  stop_panel || die 'Панель не остановилась.'
  binary_changed=1
  rm -f "$BIN" || die 'Не удалось удалить бинарник.'
  init_changed=1
  rm -f "$INIT" || die 'Не удалось удалить init-скрипт.'
  transaction=0
  say 'XKeen UI удалён. Настройки, журналы и конфигурации ядер сохранены.'
  if [ -f "$OPT/etc/lighttpd/conf.d/90-xkeenui.conf" ]; then
    say 'Найдена старая интеграция с lighttpd. Веб-сервер и его конфигурация оставлены без изменений.'
  fi
}

show_status() {
  if [ ! -f "$BIN" ]; then
    say 'Статус панели: не установлена'
  elif running; then
    say 'Статус панели: запущена'
  else
    say 'Статус панели: не запущена'
  fi
}

for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    beta|--beta|--force-prerelease) channel=beta ;;
    --local) local_package=1 ;;
    --yes) confirmed=1 ;;
    install|update|uninstall|status)
      [ -z "$action" ] || die 'Укажите только одно действие.'
      action=$arg ;;
    *) die "Неизвестный параметр: $arg. Справка: --help." ;;
  esac
done
[ "$local_package" -eq 0 ] || [ "$channel" = stable ] || die 'Выберите либо beta, либо --local.'

if [ -z "$action" ]; then
  say 'XKeen UI — установка и обслуживание'
  show_status
  say '  1. Установить / переустановить'
  say '  2. Обновить'
  say '  3. Удалить'
  say '  0. Выйти'
  printf '> '
  IFS= read -r answer 2>/dev/null </dev/tty || die 'Нет интерактивного терминала. Укажите действие или --help.'
  case "$answer" in 1) action=install ;; 2) action=update ;; 3) action=uninstall ;; 0) exit 0 ;; *) die 'Неверный выбор.' ;; esac
fi

case "$action" in
  install|update) install_panel ;;
  uninstall) uninstall_panel ;;
  status) show_status ;;
esac
