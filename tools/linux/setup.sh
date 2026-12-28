#!/usr/bin/env bash
# CaelisLux server @VERSION@: sets up, updates or removes a server on Debian, Ubuntu or Proxmox.
#
#   bash CaelisLux-@VERSION@-Server-Setup.sh           asks a few questions first
#   bash CaelisLux-@VERSION@-Server-Setup.sh --help    shows the options
#
# You can read everything it does here. Two packed files follow after the last line: the server program, and Node.js as
# nodejs.org publishes it. GPL-3.0-or-later. The source of this file is tools/linux/setup.sh.
#
# What it makes:
#   /opt/caelislux/program/<version>/   the server, and "current", which points to the version in use
#   /opt/caelislux/runtime/             Node.js, only for this server
#   /opt/caelislux/data/                accounts, messages, files and the server's key. Keep copies of this folder
#   /opt/caelislux/server.conf          the settings
#   /etc/systemd/system/caelislux.service   starts the server by itself, as the user "caelislux"
# With a name from DuckDNS (or freemyip.com, then with "freemyip" instead of "duckdns"), also:
#   /opt/caelislux/duckdns.conf             the name and its token, which only root can read
#   /etc/systemd/system/caelislux-duckdns.* tells DuckDNS this network's address every five minutes
# On Proxmox, all of this goes into a container of its own.
#
# A backup is one encrypted file, next to this setup file: CaelisLux-server-<date>.caelisbackup

set -euo pipefail
export LC_ALL=C.UTF-8

VERSION='@VERSION@'
NODE_VERSION='@NODE_VERSION@'
NODE_FOLDER='@NODE_FOLDER@'
PROGRAM_SIZE='@PROGRAM_SIZE@'
PROGRAM_SHA256='@PROGRAM_SHA256@'
NODE_SIZE='@NODE_SIZE@'
NODE_SHA256='@NODE_SHA256@'

ROOT="${CAELISLUX_TEST_ROOT:-}" # only for the automated tests
BASE="$ROOT/opt/caelislux"
UNITS="$ROOT/etc/systemd/system"
UNIT="$UNITS/caelislux.service"
EXTRA="$ROOT/run/systemd/system/caelislux.service.d"
WHO=caelislux
SELF="$(readlink -f "${BASH_SOURCE[0]:-}" 2>/dev/null || true)"
WORK=''

ACTION='' YES='' INSIDE='' OWN_CONTAINER='' DELETE_DATA=''
NAME='' STORAGE='' ADDRESS='' PORT=47480 OPEN_PORT='' TOKEN='' TOKEN_FILE='' DOMAIN='' TYPED='' HINTED='' TERMINAL=''
CONTAINER='' HOSTNAME_WISH='' IP='' PLACE='' BACKUP=yes CREATED=''
RESTORE='' TO='' TARGET='' PASSWORD='' PASSWORD_FILE='' FROM_WINDOWS='' PORT_SET='' UPLOADED='' TAKE='' TOOLS='' TOOL_NODE='' PACKAGES=''

usage() {
  cat <<HELP
CaelisLux server setup $VERSION

  bash $(basename "$SELF") [options]

Without options, it asks what to do. On Proxmox, it makes a container for the server.

  --name "My server"      The name members see. The owner can change it in the app
  --storage <GB>          Space for all pictures and files together. Usually 20
  --address <address>     Where friends reach the server over the Internet, such as chat.example.org or 203.0.113.7.
                          For a server that is there already, this changes its address
  --token-file <file>     For a name from duckdns.org or freemyip.com: a file with its token. The server then keeps the
                          name up to date. Without this option, the setup asks for the token
  --open-port             The server asks your router to let friends in, as long as it runs (UPnP)
  --port <number>         The port to listen on. Usually 47480

For Proxmox:
  --container <number>    The container's number. Usually the next free one
  --hostname <name>       The container's name. Usually caelislux
  --ip <address>          A fixed address in your home network, such as 192.168.1.50, or "automatic"
  --place <storage>       Where Proxmox keeps the container's disk
  --no-backup             No weekly backup

For a server that is there already:
  --update                Updates it to $VERSION and keeps all data
  --new-owner-link        Makes a new owner link, in case the owner lost their account
  --backup                Makes a backup: one encrypted file with everything, next to this setup file.
                          --to <file or folder> puts it somewhere else
  --remove                Removes the program. The data stays, unless you add --delete-data

  --restore <file>        Sets the server up from a backup. If there is one already, the backup takes its place
  --password-file <file>  A file with the password for --backup or --restore. Without this option, the setup asks for it

  --yes                   Asks nothing and takes the usual answers
  --version, --help
HELP
}

# ---- Talking ----

trim() { local text="${1#"${1%%[![:space:]]*}"}"; printf '%s' "${text%"${text##*[![:space:]]}"}"; }

if [ -t 1 ]; then BOLD=$'\e[1m' DIM=$'\e[2m' RED=$'\e[31m' GREEN=$'\e[32m' PLAIN=$'\e[0m'; else BOLD='' DIM='' RED='' GREEN='' PLAIN=''; fi
say() { printf '%s\n' "$*"; }
step() { printf '%s\n' "${GREEN}•${PLAIN} $*"; }
warn() { printf '%s\n' "${RED}$*${PLAIN}" >&2; }
fail() { warn "$*"; exit 1; }

# ask <variable> <question> <suggestion> <check>: the check prints what is wrong with an answer.
ask() {
  local answer problem
  while :; do
    printf '%s' "${BOLD}$2${PLAIN} [$3] "
    IFS= read -r answer || { echo; fail 'Stopped. Nothing was changed.'; }
    answer="${answer#"${answer%%[![:space:]]*}"}"
    answer="${answer%"${answer##*[![:space:]]}"}"
    [ -n "$answer" ] || answer="$3"
    if problem="$("$4" "$answer")"; then printf -v "$1" '%s' "$answer"; return 0; fi
    warn "  $problem"
  done
}

# confirm <question> <yes|no>: the second one is what Enter means.
confirm() {
  [ -z "$YES" ] || return 0
  local answer
  if [ "$2" = yes ]; then printf '%s' "${BOLD}$1${PLAIN} [Y/n] "; else printf '%s' "${BOLD}$1${PLAIN} [y/N] "; fi
  IFS= read -r answer || { echo; return 1; }
  case "${answer:-$2}" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

# Runs something and shows what it said only when it goes wrong.
quiet() {
  if "$@" >"$WORK/output" 2>&1 </dev/null; then return 0; fi
  tail -n 15 "$WORK/output" >&2
  return 1
}

# Runs a function that ends at its first error. WORKED is 0 afterwards if all went well. Don't call it after "if" or
# in front of "||": Bash would then go on after an error.
attempt() {
  set +e
  (set -e; "$@")
  WORKED=$?
  set -e
}

# ---- Checking answers ----

check_name() { [ "${#1}" -le 40 ] && [[ ! "$1" =~ [[:cntrl:]] ]] || { echo 'A name has 1 to 40 characters.'; return 1; }; }
check_storage() { [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] || { echo 'Enter a whole number of gigabytes, such as 20.'; return 1; }; }
check_port() { [[ "$1" =~ ^[1-9][0-9]{3,4}$ ]] && [ "$1" -ge 1024 ] && [ "$1" -le 65535 ] || { echo 'Choose a port from 1024 to 65535.'; return 1; }; }
check_address() {
  [ "$1" = skip ] && return 0
  local part='[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?'
  [ "${#1}" -le 260 ] && [[ "$1" =~ ^($part(\.$part)*|\[[0-9A-Fa-f:]+\])(:[0-9]{1,5})?$ ]] ||
    { echo 'Enter an address such as chat.example.org or 203.0.113.7, without "https://".'; return 1; }
}
check_hostname() { [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || { echo 'Use small letters, digits and hyphens.'; return 1; }; }
check_password() { [ "${#1}" -ge 10 ] && [ "${#1}" -le 200 ] && [[ ! "$1" =~ [[:cntrl:]] ]] || { echo 'Use at least 10 characters.'; return 1; }; }
check_choice() { [[ "$1" =~ ^[0-9]$ ]] && [ "$1" -ge 1 ] && [ "$1" -le "$CHOICES" ] || { echo "Enter a number from 1 to $CHOICES."; return 1; }; }

# ---- A name that follows a changing address ----

SERVICES='duckdns freemyip'
# my-server.duckdns.org for chat.my-server.duckdns.org:47480. Nothing for an address that no such service gives out.
free_name() {
  local host="${1,,}"
  host="${host%:*}"
  if [[ "$host" =~ ([a-z0-9-]+\.(duckdns\.org|freemyip\.com))$ ]]; then say "${BASH_REMATCH[1]}"; fi
}
service_of() { case "$(free_name "$1")" in *.duckdns.org) say duckdns ;; *.freemyip.com) say freemyip ;; esac; }
title_of() { case "$1" in duckdns) say DuckDNS ;; *) say freemyip.com ;; esac; }
domain_of() { case "$1" in duckdns) say duckdns.org ;; *) say freemyip.com ;; esac; }

restore_terminal() {
  [ -z "$TERMINAL" ] || stty "$TERMINAL" 2>/dev/null || true
  TERMINAL=''
}

# read_keys <question> [hidden|text]: reads a line into TYPED, key by key. Linux otherwise swallows Ctrl+V together with the
# Enter after it, and what's pasted seems to vanish. With "hidden" there is a star for each character, so one sees that
# something arrives. With "text", spaces count too. HINTED says that Ctrl+V was tried in vain. Returns 1 when the input ends.
read_keys() {
  local one
  TYPED='' HINTED=''
  printf '%s' "${BOLD}$1${PLAIN} "
  if [ -t 0 ]; then
    TERMINAL="$(stty -g 2>/dev/null)" || TERMINAL=''
    stty -echo -icanon min 1 time 0 2>/dev/null || true
  fi
  while :; do
    IFS= read -rsn1 one || one=$'\x04'
    case "$one" in
      '') break ;;
      $'\x04') restore_terminal; echo; return 1 ;;
      $'\x16')
        [ -z "$HINTED" ] || continue
        HINTED=yes
        echo
        warn '  Ctrl+V doesn’t paste in this window. Use a right click instead, or Ctrl+Shift+V.'
        printf '%s' "${BOLD}$1${PLAIN} "
        if [ "${2:-}" = hidden ]; then printf '%s' "${TYPED//?/*}"; else printf '%s' "$TYPED"; fi
        ;;
      $'\x7f' | $'\b') [ -z "$TYPED" ] || { TYPED="${TYPED%?}"; printf '\b \b'; } ;;
      $'\e') # an arrow key, or the mark that some windows put around what is pasted
        IFS= read -rsn1 -t 0.1 one || continue
        case "$one" in '[' | O) while IFS= read -rsn1 -t 0.1 one; do [[ "$one" != [A-Za-z~] ]] || break; done ;; esac
        ;;
      ' ') if [ "${2:-}" = text ]; then TYPED+=' '; printf ' '; fi ;; # names, links and tokens have no spaces
      [[:cntrl:][:space:]]) ;;
      *) TYPED+="$one"; if [ "${2:-}" = hidden ]; then printf '*'; else printf '%s' "$one"; fi ;;
    esac
  done
  restore_terminal
  echo
}

# check_token <token> <service>
check_token() {
  case "$2" in
    duckdns) [[ "$1" =~ ^[0-9A-Fa-f-]{36}$ ]] || { echo "A DuckDNS token has 36 characters, such as a1b2c3d4-…. This has ${#1}."; return 1; } ;;
    *) [[ "$1" =~ ^[A-Za-z0-9_-]{8,128}$ ]] || { echo 'This isn’t a complete token. Copy it once more from the page.'; return 1; } ;;
  esac
}

# Takes what the services show after claiming a name: a link for updating it, or only the token. freemyip.com's link looks
# like https://freemyip.com//update?token=… Sets TOKEN and DOMAIN, and ADDRESS if the name is in it too. Returns 1 if
# there is no token in it.
take_token() {
  local text="${1//'&amp;'/'&'}" query name='' token=''
  local link='(duckdns\.org|freemyip\.com)/+update\?([^[:space:]"<>]+)'
  if [[ "$text" =~ $link ]]; then
    DOMAIN="${BASH_REMATCH[1]}" query="&${BASH_REMATCH[2]}"
    if [[ "$query" =~ \&token=([^\&]+) ]]; then token="${BASH_REMATCH[1]}"; fi
    if [[ "$query" =~ \&domains?=([^\&,]+) ]]; then name="${BASH_REMATCH[1],,}"; fi
  elif [[ "$text" =~ ^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$ ]]; then DOMAIN=duckdns.org token="$text"
  elif [[ "$text" =~ ^(token=)?([A-Za-z0-9]{16,128})$ ]]; then DOMAIN=freemyip.com token="${BASH_REMATCH[2]}"
  else return 1; fi
  check_token "$token" "$(service_of "x.$DOMAIN")" >/dev/null || return 1
  TOKEN="$token" ADDRESS=''
  name="${name%".$DOMAIN"}"
  if is_label "$name"; then ADDRESS="$name.$DOMAIN"; fi
}
is_label() { [[ "$1" =~ ^[a-z0-9-]{1,63}$ ]]; }

# Asks how friends find this server. Sets ADDRESS, and TOKEN when the server should keep the name up to date. Both stay
# empty when the host goes on without a name.
ask_for_name() {
  local problem
  say
  say 'Your home’s address can change, so your server needs a name that stays the same. It’s free and takes a minute:'
  say "  1. Open ${BOLD}https://freemyip.com${PLAIN}, type a name you like and claim it. You don’t need an account."
  say '  2. The page then shows a link with “update?token=” in it. Copy all of it and paste it here.'
  say "${DIM}An address you have already works too, such as my-server.duckdns.org. Just Enter goes on without one.${PLAIN}"
  local name
  while :; do
    read_keys 'Link or address?' || fail 'Stopped. Nothing was changed.'
    if [ -z "$TYPED" ]; then
      if [ -n "$HINTED" ]; then warn '  Nothing has arrived.'; continue; fi
      say '  Without a name, friends need a new invite link when your home’s address changes. You can add one later.'
      return 0
    fi
    if take_token "$TYPED"; then
      while [ -z "$ADDRESS" ]; do
        read_keys "Which name did you claim? It ends with .$DOMAIN:" || fail 'Stopped. Nothing was changed.'
        name="${TYPED,,}"
        name="${name%".$DOMAIN"}"
        if is_label "$name"; then ADDRESS="$name.$DOMAIN"; else warn "  Enter the name as you’ve claimed it, such as my-server.$DOMAIN."; fi
      done
      say "  Your server gets the name $ADDRESS."
      return 0
    fi
    case "$TYPED" in
      *'/update?'*) warn '  This link isn’t complete. Copy the whole link from the page.'; continue ;;
      *.* | '['*) ;;
      *) warn '  This isn’t a whole address. If it’s the name you’ve claimed, write it with its ending, such as my-server.freemyip.com.'; continue ;;
    esac
    if problem="$(check_address "$TYPED")"; then ADDRESS="$TYPED"; ask_token; return 0; fi
    warn "  $problem"
  done
}

# Sets TOKEN, or leaves it empty when the host types "skip". Returns 1 when the input ends.
enter_token() {
  local problem service
  service="$(service_of "$ADDRESS")"
  TOKEN=''
  while :; do
    read_keys "$(title_of "$service") token?" hidden || return 1
    if [ "$TYPED" = skip ]; then
      say '  Skipped. This server doesn’t keep the name up to date.'
      return 0
    elif [ -z "$TYPED" ]; then warn '  Nothing has arrived. To paste, use a right click or Ctrl+Shift+V. To go on without a token, type skip.'
    elif problem="$(check_token "$TYPED" "$service")"; then TOKEN="$TYPED" TYPED=''; return 0
    else warn "  $problem"; fi
  done
}

# Asks for the token of a name that needs one. It stays empty if something else keeps the name up to date.
ask_token() {
  [ -z "$YES" ] && [ -z "$TOKEN" ] && [ -n "$(service_of "$ADDRESS")" ] || return 0
  if [ "$(kept_name)" = "$(free_name "$ADDRESS")" ]; then
    confirm 'This server keeps that name up to date already. Enter a new token?' no || return 0
  fi
  say "${DIM}The token is on your page there. You see a star for each character. If your router keeps the name up to date, type skip.${PLAIN}"
  enter_token || fail 'Stopped. Nothing was changed.'
}

# The name that this server keeps up to date, or nothing.
kept_name() {
  local service
  for service in $SERVICES; do
    [ ! -f "$BASE/$service.conf" ] || say "$(sed -n 's/^name = //p' "$BASE/$service.conf").$(domain_of "$service")"
  done
}

write_name_units() {
  local units="$UNITS/caelislux-$1"
  cat >"$units.service" <<UNIT_FILE
[Unit]
Description=Tells $(title_of "$1") the address of the CaelisLux server
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=$BASE/runtime/bin/node $BASE/program/current/server/name.mjs --service $1 --config $BASE/$1.conf
TimeoutStartSec=60
# Only root can read the token, so this runs as root, but without any of its rights.
CapabilityBoundingSet=
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
# Every five minutes is a lot of lines. Only what matters goes into the log.
SyslogLevel=notice
LogLevelMax=notice
UNIT_FILE
  cat >"$units.timer" <<UNIT_FILE
[Unit]
Description=Tells $(title_of "$1") the address of the CaelisLux server every five minutes

[Timer]
OnBootSec=15s
OnUnitActiveSec=5min
AccuracySec=15s

[Install]
WantedBy=timers.target
UNIT_FILE
  chmod 644 "$units.service" "$units.timer"
  systemctl daemon-reload >/dev/null 2>&1 && systemctl enable --now "caelislux-$1.timer" >/dev/null 2>&1
}
# After an update, the timers belong to the new version.
refresh_names() {
  local service
  for service in $SERVICES; do
    [ ! -f "$BASE/$service.conf" ] || write_name_units "$service" || warn "The timer for $(title_of "$service") could not be started."
  done
}
stop_names() {
  local service
  for service in $SERVICES; do
    [ -f "$UNITS/caelislux-$service.timer" ] || continue
    systemctl disable --now "caelislux-$service.timer" >/dev/null 2>&1 || true
    rm -f "${UNITS:?}/caelislux-${service:?}.service" "${UNITS:?}/caelislux-${service:?}.timer"
  done
  systemctl daemon-reload >/dev/null 2>&1 || true
}
forget_names() {
  stop_names
  rm -f "${BASE:?}/duckdns.conf" "${BASE:?}/freemyip.conf"
}

# Tries the token, and keeps it only when the service accepts it.
try_name() {
  local found full service file
  full="$(free_name "$ADDRESS")"
  service="$(service_of "$ADDRESS")"
  file="${BASE:?}/${service:?}.conf"
  rm -f "${file:?}.new"
  (umask 077 && printf '%s\n' "# Your name at $(title_of "$service") and its token, which is like a password. The setup of CaelisLux made this file." "name = ${full%%.*}" "token = $TOKEN" >"$file.new")
  if found="$("$BASE/runtime/bin/node" "$BASE/program/current/server/name.mjs" --service "$service" --config "$file.new" --say 2>&1)"; then
    forget_names
    mv -f "$file.new" "$file"
    refresh_names
    step "$full leads to $found, and your server keeps it up to date."
    return 0
  fi
  rm -f "${file:?}.new"
  warn "  $found"
  return 1
}
# Goes on until it works or the host skips it.
set_up_name() {
  while [ -n "$TOKEN" ]; do
    if try_name; then return 0; fi
    TOKEN=''
    if [ -n "$YES" ]; then
      warn "$(title_of "$(service_of "$ADDRESS")") isn’t set up. To try again, run this setup once more and choose “Let friends in from outside”."
      return 0
    fi
    enter_token || { warn 'The name isn’t kept up to date.'; return 0; }
  done
}

# ---- The packed files ----

part() {
  local size
  size="$(stat -c %s "$SELF")"
  case "$1" in
    program) dd if="$SELF" bs=1M iflag=skip_bytes,count_bytes skip="$((size - NODE_SIZE - PROGRAM_SIZE))" count="$PROGRAM_SIZE" status=none ;;
    node) dd if="$SELF" bs=1M iflag=skip_bytes,count_bytes skip="$((size - NODE_SIZE))" count="$NODE_SIZE" status=none ;;
  esac
}
hash_of() { part "$1" | sha256sum | cut -d ' ' -f 1; }
check_parts() {
  [ "$(stat -c %s "$SELF")" -gt "$((PROGRAM_SIZE + NODE_SIZE))" ] && [ "$(hash_of program)" = "$PROGRAM_SHA256" ] && [ "$(hash_of node)" = "$NODE_SHA256" ] ||
    fail 'This setup file is damaged or incomplete. Copy it here again. Nothing was changed.'
}

# ---- The server on this system ----

settings_there() { [ -f "$BASE/server.conf" ]; }
installed() { settings_there && [ -L "$BASE/program/current" ]; }
installed_version() { basename "$(readlink "$BASE/program/current")"; }
# setting <key> [file]: what it says in server.conf.
setting() { sed -n "/^$1[[:space:]]*=/{s/^[^=]*=[[:space:]]*//p;q}" "${2:-$BASE/server.conf}"; }
# newer <one> <other>: 1.0.0-pre.1 comes before 1.0.0-pre.1.1, and both before 1.0.0. For sort, only a "~" means that.
newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | tr - '~' | sort -V | tail -n 1)" = "$(tr - '~' <<<"$1")" ]; }

check_system() {
  local id='' like=''
  if [ -f "$ROOT/etc/os-release" ]; then
    id="$(. "$ROOT/etc/os-release" && echo "${ID:-}")"
    like="$(. "$ROOT/etc/os-release" && echo "${ID_LIKE:-}")"
  fi
  case " $id $like " in *' debian '* | *' ubuntu '*) ;; *) fail 'This setup is made for Debian, Ubuntu and Proxmox. Nothing was changed.' ;; esac
  [ -d "$ROOT/run/systemd/system" ] || fail 'This system doesn’t use systemd, which starts the server by itself. Nothing was changed.'
  local entry
  for entry in "$BASE"/*; do
    case "${entry##*/}" in '*' | program | runtime | runtime.new | runtime.old | data | server.conf | server.conf.new | duckdns.conf | duckdns.conf.new | freemyip.conf | freemyip.conf.new) ;; *) fail "$BASE is already used by something else ($entry). Nothing was changed." ;; esac
  done
}

add_packages() {
  [ -z "$PACKAGES" ] || return 0
  PACKAGES=yes
  local missing=()
  command -v xz >/dev/null || missing+=(xz-utils)
  ldconfig -p 2>/dev/null | grep -F 'libstdc++.so.6' >/dev/null || missing+=(libstdc++6)
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
  if [ -n "$INSIDE" ]; then
    # The container was just made for this server, so it also gets Debian's updates, now and later by itself.
    step 'Getting Debian’s updates. This can take a few minutes.'
    quiet apt-get update || fail 'Debian’s updates can’t be reached. Does the container have Internet access?'
    quiet apt-get -y -o Dpkg::Options::=--force-confold dist-upgrade || fail 'Debian’s updates could not be installed.'
    quiet apt-get -y install --no-install-recommends unattended-upgrades ca-certificates "${missing[@]}" || fail 'Debian’s packages could not be installed.'
    printf '%s\n' 'APT::Periodic::Update-Package-Lists "1";' 'APT::Periodic::Unattended-Upgrade "1";' >"$ROOT/etc/apt/apt.conf.d/20auto-upgrades"
  elif [ "${#missing[@]}" -gt 0 ]; then
    step "Installing ${missing[*]}"
    quiet apt-get update || fail 'The package lists can’t be reached.'
    quiet apt-get -y install --no-install-recommends "${missing[@]}" || fail "These packages could not be installed: ${missing[*]}"
  fi
}

# Debian's container template starts SSH, but nobody needs it here: Proxmox opens a container without it. If someone
# has set a password or a key, they want to use it, and it stays on.
close_ssh() {
  [ -n "$OWN_CONTAINER" ] && [ -f "$ROOT/etc/ssh/sshd_config" ] || return 0
  if grep -E '^[^:]+:[$]' "$ROOT/etc/shadow" >/dev/null 2>&1 || [ -s "$ROOT/root/.ssh/authorized_keys" ]; then return 0; fi
  systemctl disable --now ssh.socket ssh.service >/dev/null 2>&1 || true
}

add_user() {
  getent passwd "$WHO" >/dev/null || quiet useradd --system --user-group --home-dir "$BASE/data" --no-create-home --shell /usr/sbin/nologin "$WHO" ||
    fail "The user $WHO could not be made."
}

# Unpacks into new folders. What is running isn't touched yet.
unpack() {
  mkdir -p "$BASE/program"
  chmod 755 "$BASE" "$BASE/program"
  rm -rf "$BASE/program/$VERSION.new" "$BASE/runtime.new"
  mkdir "$BASE/program/$VERSION.new"
  part program | tar -xzf - --no-same-owner -C "$BASE/program/$VERSION.new"
  if [ "$("$BASE/runtime/bin/node" --version 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
    mkdir "$BASE/runtime.new"
    part node >"$WORK/node.packed"
    tar -xf "$WORK/node.packed" --no-same-owner --strip-components=1 -C "$BASE/runtime.new" "$NODE_FOLDER/bin/node" "$NODE_FOLDER/LICENSE"
    rm -f "$WORK/node.packed"
    [ "$("$BASE/runtime.new/bin/node" --version)" = "v$NODE_VERSION" ] || fail 'Node.js doesn’t run on this system.'
  fi
}

# Puts the unpacked files in place. The old runtime stays as runtime.old until all is well.
switch_over() {
  rm -rf "${BASE:?}/program/$VERSION"
  mv "$BASE/program/$VERSION.new" "$BASE/program/$VERSION"
  if [ -d "$BASE/runtime.new" ]; then
    rm -rf "$BASE/runtime.old"
    [ ! -d "$BASE/runtime" ] || mv "$BASE/runtime" "$BASE/runtime.old"
    mv "$BASE/runtime.new" "$BASE/runtime"
  fi
  point_to "$VERSION"
}
point_to() {
  rm -f "$BASE/program/current.new"
  ln -s "$1" "$BASE/program/current.new"
  mv -fT "$BASE/program/current.new" "$BASE/program/current"
}

write_settings() {
  local each=2
  [ "$STORAGE" -ge 2 ] || each="$STORAGE"
  {
    say '# Settings of your CaelisLux server. They count from the next start: systemctl restart caelislux'
    say
    say '# The name members see. A name chosen in the app stays, until you write another one here.'
    say "name = $NAME"
    say
    say '# Where friends reach the server over the Internet, such as chat.example.org or 203.0.113.7.'
    say '# One line for each address. Addresses in your home network are found by themselves.'
    if [ -n "$ADDRESS" ]; then say "address = $ADDRESS"; else say '#address = chat.example.org'; fi
    say
    say '# The TCP port. Your router has to pass it on to this machine. With "open-port = yes", the server asks it to (UPnP).'
    say "port = $PORT"
    say "open-port = ${OPEN_PORT:-no}"
    say
    say '# Space for all pictures and files together, and for those of one person, in GB.'
    say "storage = $STORAGE"
    say "storage-each = $each"
    say
    say '# Space for all mailboxes together, in GB. There are none until you switch them on in the app.'
    say 'mailboxes = 2'
  } >"$BASE/server.conf.new"
  chmod 644 "$BASE/server.conf.new"
  mv -f "$BASE/server.conf.new" "$BASE/server.conf"
}

start_command() { say "$BASE/runtime/bin/node $BASE/program/current/server/main.mjs --config $BASE/server.conf --data $BASE/data"; }
write_unit() {
  mkdir -p "$(dirname "$UNIT")"
  cat >"$UNIT" <<UNIT_FILE
[Unit]
Description=CaelisLux server
Wants=network-online.target
After=network-online.target

[Service]
User=$WHO
Group=$WHO
ExecStart=$(start_command)
Restart=on-failure
RestartSec=5
UMask=0077
LimitNOFILE=65536
# The server may write only to its data folder, and use nothing of the system that it doesn't need.
ProtectSystem=strict
ReadWritePaths=$BASE/data
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectControlGroups=yes
ProtectKernelModules=yes
ProtectKernelTunables=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
UNIT_FILE
  chmod 644 "$UNIT"
  quiet systemctl daemon-reload
}

port_taken() { (exec 9<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# What the server has said since its last start.
last_log() { journalctl -q -o cat --no-pager -n 200 "_SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value caelislux)" 2>/dev/null || true; }

answers() {
  "$BASE/runtime/bin/node" -e 'const fail = () => process.exit(1);
    require("https").get({ host: "127.0.0.1", port: process.argv[1], rejectUnauthorized: false, timeout: 3000 }, (response) => {
      let text = "";
      response.on("data", (more) => { text += more; });
      response.on("end", () => process.exit(text.startsWith("This is a CaelisLux server") ? 0 : 1));
    }).on("error", fail).on("timeout", fail);' "$1" 2>/dev/null
}

# Starts the server and waits until it really answers.
start_server() {
  local port tries
  port="$(setting port)"
  quiet systemctl restart caelislux || return 1
  for ((tries = 0; tries < 40; tries++)); do
    if answers "${port:-47480}"; then return 0; fi
    sleep 0.5
    systemctl is-active --quiet caelislux || break # it ended by itself
  done
  warn 'The server didn’t start. It said:'
  last_log | tail -n 15 >&2
  return 1
}

# There is only one while the server has no owner. The server says it before "The server is running".
show_owner_link() {
  local link='' log tries
  for ((tries = 0; tries < 20; tries++)); do
    log="$(last_log)"
    link="$(grep -oE 'caelislux://join/[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)?' <<<"$log" | tail -n 1 || true)"
    case "$log" in *'The server is running'*) break ;; esac
    sleep 0.5
  done
  [ -n "$link" ] || return 0
  say
  say "${BOLD}This is the owner link.${PLAIN} Copy it into your CaelisLux app to become the owner. It works once, so don’t share it:"
  say
  say "$link"
}

# ---- Setting up ----

ask_about_server() {
  if [ -z "$YES" ]; then
    [ -n "$NAME" ] || ask NAME 'Name of your server?' 'My server' check_name
    if [ -n "$ADDRESS" ]; then ask_token
    elif confirm 'Should friends outside your home be able to join? Your server then asks your router to let them in.' yes; then
      OPEN_PORT=yes
      ask_for_name
    fi
  fi
  NAME="${NAME:-My server}"
}
# Returns 1 when the host wants to change something first.
go_on() {
  [ -z "$YES" ] || return 0
  local answer
  while :; do
    printf '%s' "${BOLD}Set it up now?${PLAIN} Enter means yes, c changes something, n stops. "
    IFS= read -r answer || { echo; fail 'Stopped. Nothing was changed.'; }
    case "$answer" in '' | [Yy]*) return 0 ;; [Cc]*) return 1 ;; [Nn]*) fail 'Stopped. Nothing was changed.' ;; esac
  done
}

install_steps() {
  add_packages
  close_ssh
  add_user
  step "Unpacking CaelisLux $VERSION and Node.js $NODE_VERSION"
  unpack
  switch_over
  mkdir -p "$BASE/data"
  chown -R "$WHO:$WHO" "$BASE/data"
  chmod 700 "$BASE/data"
  if [ -n "$RESTORE" ]; then
    step 'Unpacking the backup'
    own_tool open --data "$BASE/data" <"$RESTORE"
    own_tool finish --data "$BASE/data" >"$WORK/old"
    take_settings
    put_setting port "$PORT"
    put_setting storage "$STORAGE"
    [ -z "$ADDRESS" ] || put_setting address "$ADDRESS"
    [ -z "$OPEN_PORT" ] || put_setting open-port yes
  else settings_there || write_settings; fi
  write_unit
  step 'Starting the server'
  quiet systemctl enable caelislux
  start_server
}
agree_on_server() {
  while [ -z "$INSIDE" ]; do
    say
    say "This sets up CaelisLux $VERSION in $BASE and starts it by itself from now on."
    say "Pictures and files get up to $STORAGE GB, and the server uses port $PORT."
    if go_on; then break; fi
    ask STORAGE 'Space for pictures and files, in GB?' "$STORAGE" check_storage
    ask PORT 'Port?' "$PORT" check_port
  done
}
install_server() {
  local had_data='' had_settings=''
  [ ! -d "$BASE/data" ] || had_data=yes
  if [ -n "$RESTORE" ]; then
    [ -n "$INSIDE" ] || say "This sets up a server from $(basename "$RESTORE")."
    add_packages # opening the backup may need xz
    read_backup
    if settings_there; then
      had_settings=yes
      cp -p "$BASE/server.conf" "$WORK/server.conf"
      say "There is data of an earlier server here (“$(setting name)”). It isn’t deleted: it moves into a folder of its own."
    fi
    agree_on_server
  elif settings_there; then
    had_settings=yes
    PORT="$(setting port)" PORT="${PORT:-47480}"
    say "There is data of an earlier server here (“$(setting name)”). The new one goes on with it."
    confirm 'Go on?' yes || fail 'Stopped. Nothing was changed.'
  else
    ask_about_server
    STORAGE="${STORAGE:-20}"
    agree_on_server
  fi
  port_taken "$PORT" && fail "Port $PORT is already used by another program on this system. Nothing was changed."
  [ -n "$INSIDE" ] || say
  attempt install_steps
  if [ "$WORKED" != 0 ]; then
    # Back to how it was. Data that was here before stays.
    systemctl disable --now caelislux >/dev/null 2>&1 || true
    if [ -n "$RESTORE" ] && [ -n "$had_data" ]; then
      own_tool undo --data "$BASE/data" || true
      own_tool clean --data "$BASE/data" || true
      [ -z "$had_settings" ] || cp -p "$WORK/server.conf" "$BASE/server.conf"
    fi
    rm -rf "${UNITS:?}/caelislux.service" "${BASE:?}/program" "${BASE:?}/runtime" "${BASE:?}/runtime.new" "${BASE:?}/runtime.old"
    [ -n "$had_data" ] || rm -rf "${BASE:?}/data"
    [ -n "$had_settings" ] || rm -f "${BASE:?}/server.conf" "${BASE:?}/server.conf.new"
    rmdir "$BASE" 2>/dev/null || true
    systemctl daemon-reload >/dev/null 2>&1 || true
    fail 'The server could not be set up. What was made is removed again.'
  fi
  if [ -n "$RESTORE" ]; then after_restore; fi
  refresh_names
  set_up_name
  say
  say "${GREEN}${BOLD}Your server is running.${PLAIN}"
  [ -z "$RESTORE" ] || tell_about_restore
  show_outside
  show_owner_link
}

# What the server says about the router: open, shared, taken, refused or none. Nothing if it doesn't ask the router.
router_state() {
  [ "$(setting open-port)" = yes ] || return 0
  local tries state=''
  for ((tries = 0; tries < 30; tries++)); do
    state="$(last_log | sed -n 's/^Router: \([a-z]*\)\..*/\1/p' | tail -n 1)"
    [ -z "$state" ] || break
    sleep 0.5
  done
  say "${state:-none}"
}
# Says whether friends get in from outside, and what is left to do.
show_outside() {
  local state address port device gateway
  state="$(router_state)"
  address="$(setting address)"
  port="$(setting port)"
  port="${port:-47480}"
  say
  if [ -z "$state" ] && [ -z "$address" ]; then
    say 'It works in your home network. To let friends in from outside, run this setup again.'
    return 0
  fi
  case "$state" in
    open) say "Your router lets friends in. It has opened port $port for your server." ;;
    shared)
      warn 'Your Internet provider shares one address between several homes, so friends can’t reach your server from outside.'
      warn 'Ask the provider for a public IPv4 address of your own.'
      return 0
      ;;
    *)
      device="$(hostname -I 2>/dev/null | cut -d ' ' -f 1 || true)"
      gateway="$(ip -4 route show default 2>/dev/null | awk '{ print $3; exit }' || true)"
      say "${BOLD}One step is left: your router has to let friends in.${PLAIN} Skip this if you’ve done it already."
      [ "$state" != taken ] || say "Right now, it sends friends to another device, so change what is there for port $port."
      say "  1. Open the settings of your router${gateway:+, usually at http://$gateway}"
      say '  2. Look for “port forwarding”, also called NAT or virtual server, and add this:'
      say "       TCP, outside port $port, inside port $port, to $(uname -n)${device:+ ($device)}"
      say '  3. If your router can, let it always give this device the same address (often under DHCP).'
      ;;
  esac
  if [ -n "$address" ]; then
    case "$address" in *:*) ;; *) address="$address:$port" ;; esac
    say "To test it, switch off Wi-Fi on your phone and open https://$address"
    say 'After a warning, it says that this is a CaelisLux server.'
  fi
  if [ -z "$INSIDE" ] && command -v ufw >/dev/null && ufw status 2>/dev/null | grep -F 'Status: active' >/dev/null; then
    say "The firewall of this system is on. Let friends through with: ufw allow $port/tcp"
  fi
}

update_steps() {
  add_packages
  close_ssh
  step "Unpacking CaelisLux $VERSION"
  unpack
  step 'Stopping the server for a moment'
  quiet systemctl stop caelislux
  rm -rf "$BASE/data/before-update"
  mkdir "$BASE/data/before-update" # in the data folder, only the server and root can read it
  local file
  for file in server.db server.db-wal server.db-shm; do [ ! -f "$BASE/data/$file" ] || cp -p "$BASE/data/$file" "$BASE/data/before-update/"; done
  # The mailboxes can be big. Without room for a copy the update still goes on, because their messages are also on the senders' devices.
  for file in mailboxes.db mailboxes.db-wal mailboxes.db-shm; do
    [ -f "$BASE/data/$file" ] || continue
    cp -p "$BASE/data/$file" "$BASE/data/before-update/" 2>/dev/null || { rm -f "$BASE/data/before-update/mailboxes.db" "$BASE/data/before-update/mailboxes.db-wal" "$BASE/data/before-update/mailboxes.db-shm"; break; }
  done
  touch "$WORK/changing"
  switch_over
  write_unit
  step 'Starting the new version'
  start_server
}

update_server() {
  local before file folder
  before="$(installed_version)"
  if newer "$before" "$VERSION"; then fail "A newer version is installed ($before). An older one could not read its data. Nothing was changed."; fi
  if [ "$before" = "$VERSION" ]; then
    say "CaelisLux $VERSION is installed already."
    [ -z "$YES" ] || return 0
    confirm 'Put its files in place again?' no || return 0
  else
    say "This updates your server from $before to $VERSION. All data stays, and it is offline for a few seconds."
    confirm 'Go on?' yes || fail 'Stopped. Nothing was changed.'
  fi
  cp -p "$UNIT" "$WORK/unit"
  # Kept under another name, so that the same version can be put in place again too.
  rm -rf "$WORK/program" && cp -a "$BASE/program/$before" "$WORK/program"
  attempt update_steps
  if [ "$WORKED" != 0 ]; then
    if [ -f "$WORK/changing" ]; then
      systemctl stop caelislux >/dev/null 2>&1 || true
      rm -rf "$BASE/program/$VERSION" "${BASE:?}/program/$before"
      cp -a "$WORK/program" "$BASE/program/$before"
      point_to "$before"
      if [ -d "$BASE/runtime.old" ]; then rm -rf "$BASE/runtime" && mv "$BASE/runtime.old" "$BASE/runtime"; fi
      rm -f "$BASE/data/server.db" "$BASE/data/server.db-wal" "$BASE/data/server.db-shm"
      [ ! -f "$BASE/data/before-update/mailboxes.db" ] || rm -f "$BASE/data/mailboxes.db" "$BASE/data/mailboxes.db-wal" "$BASE/data/mailboxes.db-shm"
      for file in "$BASE/data/before-update/"*; do [ ! -f "$file" ] || cp -p "$file" "$BASE/data/"; done
      cp -p "$WORK/unit" "$UNIT"
      systemctl daemon-reload >/dev/null 2>&1 || true
    fi
    rm -rf "$BASE/program/$VERSION.new" "$BASE/runtime.new"
    attempt start_server
    [ "$WORKED" = 0 ] || fail "The update didn’t work, and $before doesn’t start any more either. Your messages from before are in $BASE/data/before-update."
    rm -rf "$BASE/data/before-update"
    fail "The update didn’t work, so your server runs with $before again. Nothing is lost."
  fi
  rm -rf "$BASE/data/before-update" "$BASE/runtime.old"
  refresh_names
  # The version before stays as a spare. Older ones go.
  for folder in "$BASE/program/"*/; do
    folder="$(basename "$folder")"
    if [[ "$folder" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-pre\.[0-9]+(\.[0-9]+)?)?(\.new)?$ ]] && [ "$folder" != "$VERSION" ] && [ "$folder" != "$before" ]; then rm -rf "${BASE:?}/program/$folder"; fi
  done
  say
  say "${GREEN}${BOLD}Your server runs with $VERSION now.${PLAIN}"
  show_owner_link # after the owner deleted the server in the app, it is a new, empty one
}

# ---- Backups ----

# The program of this setup file, with its server/backup.mjs. It also works for a server that is older or not there yet.
open_tools() {
  [ -z "$TOOLS" ] || return 0
  TOOLS="$(mktemp -d)"
  chmod 755 "$TOOLS" # the server's user has to read it too. There is nothing secret in it
  part program | tar -xzf - --no-same-owner -C "$TOOLS"
  TOOL_NODE="$BASE/runtime/bin/node"
  if [ "$("$TOOL_NODE" --version 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
    mkdir "$TOOLS/runtime"
    part node >"$TOOLS/node.packed"
    tar -xf "$TOOLS/node.packed" --no-same-owner --strip-components=1 -C "$TOOLS/runtime" "$NODE_FOLDER/bin/node"
    rm -f "$TOOLS/node.packed"
    TOOL_NODE="$TOOLS/runtime/bin/node"
    [ "$("$TOOL_NODE" --version 2>/dev/null || true)" = "v$NODE_VERSION" ] || fail 'Node.js doesn’t run on this system. Nothing was changed.'
  fi
}
# Whatever touches the data runs as the server's own user, so that it can't do more than the server.
own_tool() { (cd / && CAELISLUX_PASSWORD="$PASSWORD" exec runuser -u "$WHO" -- "$TOOL_NODE" "$TOOLS/server/backup.mjs" "$@"); }

suggest_password() {
  local letters
  letters="$(head -c 1000 /dev/urandom | tr -dc 'abcdefghjkmnpqrstuvwxyz23456789')"
  say "${letters:0:4}-${letters:4:4}-${letters:8:4}-${letters:12:4}"
}
choose_password() {
  [ -z "$PASSWORD" ] || return 0
  [ -z "$YES" ] || fail 'The backup needs a password. Add --password-file and a file with it. Nothing was changed.'
  local suggested problem
  suggested="$(suggest_password)"
  say "The backup gets a password. Just Enter takes this one: ${BOLD}$suggested${PLAIN}"
  while :; do
    read_keys 'Password?' text || fail 'Stopped. Nothing was changed.'
    PASSWORD="$(trim "$TYPED")"
    if [ -z "$PASSWORD" ]; then
      if [ -n "$HINTED" ]; then warn '  Nothing has arrived.'; continue; fi
      PASSWORD="$suggested"
    fi
    if problem="$(check_password "$PASSWORD")"; then break; fi
    warn "  $problem"
  done
  say "Write it down or put it into a password manager. Nobody can reset it: ${BOLD}$PASSWORD${PLAIN}"
  say
}

# Sets TARGET, where the backup goes: next to this setup file, unless --to says something else.
choose_target() {
  local folder number=1 name
  name="CaelisLux-server-$(date +%F)"
  folder="$(dirname "$SELF")"
  if [ -n "$TO" ] && [ ! -d "$TO" ]; then
    [ ! -e "$TO" ] || fail "There is something called $TO already. Nothing was changed."
    [ -d "$(dirname "$TO")" ] || fail "There is no folder $(dirname "$TO"). Nothing was changed."
    TARGET="$TO"
    return 0
  elif [ -n "$TO" ]; then folder="${TO%/}"
  elif [ -n "$FROM_WINDOWS" ]; then
    folder="$folder/caelislux-backup" # "Set up a server.cmd" fetches what is in there
    mkdir -p "$folder"
    chown --reference="$SELF" "$folder"
  fi
  TARGET="$folder/$name.caelisbackup"
  while [ -e "$TARGET" ]; do number="$((number + 1))"; TARGET="$folder/$name-$number.caelisbackup"; done
}
# hand_over: the backup is at TARGET now. Whoever copied the setup file here may copy the backup too.
hand_over() {
  local size file
  if [ -L "$TARGET" ] || [ ! -f "$TARGET" ]; then fail 'Something went wrong with the backup.'; fi
  chown --reference="$SELF" "$TARGET"
  chmod 600 "$TARGET"
  [ -z "$OWN_CONTAINER" ] || return 0
  size="$(stat -c %s "$TARGET")"
  say
  say "${GREEN}${BOLD}Your backup is ready${PLAIN} ($(((size + 1048575) / 1048576)) MB): $TARGET"
  if [ -n "$FROM_WINDOWS" ]; then
    # That folder is only for handing over the newest one.
    for file in "$(dirname "$TARGET")"/*.caelisbackup; do [ "$file" = "$TARGET" ] || rm -f "$file"; done
    exit 10
  fi
  say 'Copy it to another machine. If it’s only on this one, it is lost together with it.'
}

backup_steps() {
  local service named='' running=''
  if systemctl is-active --quiet caelislux; then running=yes; touch "$WORK/stopped"; fi
  step 'Copying the messages. The server is offline for a moment'
  quiet systemctl stop caelislux
  own_tool copy --data "$BASE/data"
  [ -z "$running" ] || start_server
  rm -f "$WORK/stopped"
  step 'Making the backup. With many pictures and files, this takes a while'
  for service in $SERVICES; do [ ! -f "$BASE/$service.conf" ] || named="$service"; done
  if [ -n "$named" ]; then own_tool make --data "$BASE/data" --config "$BASE/server.conf" --service "$named" <"$BASE/$named.conf"
  else own_tool make --data "$BASE/data" --config "$BASE/server.conf" </dev/null; fi
}
make_backup() {
  choose_target
  say 'This puts everything of your server into one encrypted file: messages, pictures, members, settings and its key.'
  choose_password
  open_tools
  attempt backup_steps
  if [ "$WORKED" = 0 ]; then
    if mv "$BASE/data/making-backup/server.caelisbackup" "$TARGET"; then WORKED=0; else WORKED=1; rm -f "$TARGET"; fi
  elif [ -f "$WORK/stopped" ]; then
    rm -f "$WORK/stopped"
    attempt start_server
    WORKED=1
  fi
  own_tool clean --data "$BASE/data" || true
  [ "$WORKED" = 0 ] || fail 'There is no backup. Your server goes on as before.'
  hand_over
}

# The newest backup next to this setup file, or nothing.
newest_backup() {
  local file newest=''
  for file in "$(dirname "$SELF")"/*.caelisbackup "$(dirname "$SELF")"/caelislux-backup/*.caelisbackup; do
    [ -f "$file" ] || continue
    if [ -z "$newest" ] || [ "$file" -nt "$newest" ]; then newest="$file"; fi
  done
  say "$newest"
}
offer_backup() {
  [ -z "$RESTORE$YES$INSIDE" ] || return 0
  local newest
  newest="$(newest_backup)"
  [ -n "$newest" ] || return 0
  say "There is a backup here: $(basename "$newest")"
  if confirm 'Should the new server be set up from it?' yes; then RESTORE="$newest"; fi
  say
}
find_backup() {
  [ -n "$RESTORE" ] || RESTORE="$(newest_backup)"
  [ -n "$RESTORE" ] || fail 'Copy your backup into the folder of this setup file first. On Windows, drag it onto “Set up a server.cmd”. Nothing was changed.'
}

about() { sed -n "s/^$1 = //p" "$WORK/look/about"; }
# Asks for the password until it opens the backup. Then all of it has been read once, and its settings are known.
read_backup() {
  local result
  open_tools
  mkdir -p "$WORK/look"
  while :; do
    if [ -z "$PASSWORD" ]; then
      [ -z "$YES" ] || fail 'The backup has a password. Add --password-file and a file with it. Nothing was changed.'
      read_keys 'Password of the backup?' text || fail 'Stopped. Nothing was changed.'
      PASSWORD="$(trim "$TYPED")"
      [ -n "$PASSWORD" ] || { warn '  Nothing has arrived. To paste, use a right click or Ctrl+Shift+V.'; continue; }
    fi
    step 'Reading the backup'
    result=0
    CAELISLUX_PASSWORD="$PASSWORD" "$TOOL_NODE" "$TOOLS/server/backup.mjs" look --to "$WORK/look" <"$RESTORE" || result=$?
    [ "$result" != 0 ] || break
    if [ "$result" != 3 ] || [ -n "$PASSWORD_FILE" ]; then fail 'Nothing was changed.'; fi
    PASSWORD=''
  done
  [ -n "$INSIDE" ] || say "It has the server “$(about title)”, as it was on $(about made)."
  if ! installed; then
    [ -n "$INSIDE" ] || say 'If the old server still runs somewhere, switch it off now. Members can’t tell the two apart.'
    local kept="$WORK/look/server.conf"
    NAME="$(about title)"
    if [ -z "$PORT_SET" ]; then PORT="$(setting port "$kept")"; check_port "$PORT" >/dev/null || PORT=47480; fi
    if [ -z "$STORAGE" ]; then STORAGE="$(setting storage "$kept")"; check_storage "$STORAGE" >/dev/null || STORAGE=20; fi
  fi
}
take_settings() {
  cp "$WORK/look/server.conf" "$BASE/server.conf.new"
  chmod 644 "$BASE/server.conf.new"
  mv -f "$BASE/server.conf.new" "$BASE/server.conf"
}
# The server from the backup runs now. If it kept a name up to date, this one goes on with that.
after_restore() {
  own_tool clean --data "$BASE/data" || true
  local service
  service="$(about service)"
  [ -z "$ADDRESS$TOKEN" ] || return 0
  ADDRESS="$(setting address)"
  if [ -n "$service" ] && [ "$(free_name "$ADDRESS")" = "$(about name).$(domain_of "$service")" ] && check_token "$(about token)" "$service" >/dev/null; then TOKEN="$(about token)"
  elif [ -n "$(kept_name)" ] && [ "$(kept_name)" != "$(free_name "$ADDRESS")" ]; then forget_names; fi
}
tell_about_restore() {
  say "It is “$(about title)”, as it was on $(about made). Members come back by themselves."
  if [ -s "$WORK/old" ]; then say "What was here before is in $BASE/data/$(cat "$WORK/old"). Delete that folder when you don’t need it any more."; fi
  drop_upload
}
# "Set up a server.cmd" copied the backup here only for this. It's still on the PC.
drop_upload() { [ -z "$UPLOADED" ] || rm -f "$RESTORE"; }

restore_steps() {
  step 'Stopping the server for a moment'
  quiet systemctl stop caelislux
  own_tool finish --data "$BASE/data" >"$WORK/old"
  [ -z "$TAKE" ] || take_settings
  step 'Starting the server from the backup'
  start_server
}
restore_backup() {
  local before key same=yes kept="$WORK/look/server.conf"
  [ -z "$ADDRESS$OPEN_PORT" ] || fail 'There is a server here already. Restore the backup first, and change the address after that. Nothing was changed.'
  find_backup
  before="$(installed_version)"
  if newer "$before" "$VERSION"; then fail "A newer version is installed ($before). Use the setup file of that one. Nothing was changed."; fi
  say "This restores $(basename "$RESTORE")."
  read_backup
  say 'It takes the place of the server that is here now. That one isn’t deleted: its data moves into a folder of its own.'
  confirm 'Go on?' yes || fail 'Stopped. Nothing was changed.'
  for key in address port; do [ "$(setting "$key")" = "$(setting "$key" "$kept")" ] || same=''; done
  if [ -z "$same" ]; then
    say
    say 'The settings are different too:'
    say "  In the backup   address $(setting address "$kept" | grep . || say none), port $(setting port "$kept")"
    say "  Here            address $(setting address | grep . || say none), port $(setting port)"
    if confirm 'Take those from the backup? Members look for the server there.' yes; then TAKE=yes; fi
  fi
  if [ "$before" != "$VERSION" ]; then
    say
    say 'Your server needs a newer version for this.'
    update_server
    say
  fi
  cp -p "$BASE/server.conf" "$WORK/server.conf"
  step 'Unpacking the backup'
  own_tool open --data "$BASE/data" <"$RESTORE" || fail 'Nothing was changed.'
  attempt restore_steps
  if [ "$WORKED" != 0 ]; then
    systemctl stop caelislux >/dev/null 2>&1 || true
    own_tool undo --data "$BASE/data" || true
    own_tool clean --data "$BASE/data" || true
    cp -p "$WORK/server.conf" "$BASE/server.conf"
    attempt start_server
    fail 'The server from the backup didn’t start, so everything is as it was before.'
  fi
  if [ -n "$TAKE" ]; then after_restore; set_up_name; else own_tool clean --data "$BASE/data" || true; fi
  say
  say "${GREEN}${BOLD}Your server is back.${PLAIN}"
  tell_about_restore
  show_outside
  show_owner_link
}

# On Proxmox: makes a backup inside the container and takes it out.
backup_container() {
  local id="$1" inside_file=/root/caelislux.caelisbackup options=()
  choose_target
  [ -z "$YES" ] || options+=(--yes)
  pct exec "$id" -- rm -f "$inside_file"
  inside "$id" --backup --to "$inside_file" "${options[@]}"
  if ! quiet pct pull "$id" "$inside_file" "$TARGET"; then
    rm -f "$TARGET"
    pct exec "$id" -- rm -f "$inside_file" || true
    fail 'The backup could not be copied out of the container. Is there enough space on this Proxmox?'
  fi
  pct exec "$id" -- rm -f "$inside_file" || true
  hand_over
}

# ---- Other things ----

# put_setting <key> <value>: changes that line in server.conf, or adds it.
put_setting() {
  awk -v key="$1" -v line="$1 = $2" '$0 ~ "^#?" key "[[:space:]]*=" { if (!done) print line; done = 1; next } { print } END { if (!done) print line }' \
    "$BASE/server.conf" >"$BASE/server.conf.new"
  chmod 644 "$BASE/server.conf.new"
  mv -f "$BASE/server.conf.new" "$BASE/server.conf"
}

change_outside() {
  if [ -n "$ADDRESS" ]; then ask_token
  elif [ -z "$OPEN_PORT" ]; then
    ask_for_name
    if [ "$(setting open-port)" != yes ] && confirm 'Should your server also ask your router to let friends in? Say no if you’ve set that up already.' yes; then OPEN_PORT=yes; fi
  fi
  [ -n "$ADDRESS$OPEN_PORT" ] || { say 'Nothing was changed.'; return 0; }
  if [ -n "$TOKEN$OPEN_PORT" ] && [ ! -f "$BASE/program/current/server/name.mjs" ]; then
    say 'Your server needs a newer version for this.'
    update_server
    say
  fi
  if [ -n "$TOKEN" ]; then set_up_name
  elif [ -n "$ADDRESS" ] && [ -n "$(kept_name)" ] && [ "$(kept_name)" != "$(free_name "$ADDRESS")" ]; then
    say "The old name $(kept_name) is no longer kept up to date."
    forget_names
  fi
  cp -p "$BASE/server.conf" "$WORK/server.conf"
  [ -z "$ADDRESS" ] || put_setting address "$ADDRESS"
  [ -z "$OPEN_PORT" ] || put_setting open-port yes
  attempt start_server
  if [ "$WORKED" != 0 ]; then
    cp -p "$WORK/server.conf" "$BASE/server.conf"
    attempt start_server
    fail 'The server didn’t accept this, so the old settings are back.'
  fi
  [ -z "$ADDRESS" ] || say "${GREEN}${BOLD}New invite links now lead to $ADDRESS.${PLAIN}"
  say 'Members with CaelisLux 0.5.2 or newer get a new address by themselves the next time they connect.'
  show_outside
}

new_owner_link() {
  say 'This makes a new owner link. Whoever uses it becomes the owner, and the owner until now becomes an admin.'
  confirm 'Go on?' no || fail 'Stopped. Nothing was changed.'
  # Only for this one start.
  mkdir -p "$EXTRA"
  printf '[Service]\nExecStart=\nExecStart=%s --new-owner-link\n' "$(start_command)" >"$EXTRA/owner.conf"
  quiet systemctl daemon-reload
  attempt start_server
  rm -rf "$EXTRA"
  quiet systemctl daemon-reload
  [ "$WORKED" = 0 ] || fail 'No owner link could be made.'
  show_owner_link
}

remove_server() {
  local typed name
  name="$(setting name)"
  if [ -n "$DELETE_DATA" ]; then
    say "This removes the server and deletes all its accounts, messages and files. ${BOLD}Nobody can bring them back.${PLAIN}"
    if [ -z "$YES" ]; then
      printf '%s' "To go on, type the server’s name (“$name”): "
      IFS= read -r typed || typed=''
      [ "$typed" = "$name" ] || fail 'That isn’t the name. Nothing was changed.'
    fi
  else
    say "This stops the server and removes the program. Accounts, messages and files stay in $BASE/data."
    confirm 'Go on?' no || fail 'Stopped. Nothing was changed.'
  fi
  systemctl disable --now caelislux >/dev/null 2>&1 || true
  stop_names
  rm -rf "$UNIT" "$BASE/program" "$BASE/runtime" "$BASE/runtime.old" "$BASE/runtime.new"
  systemctl daemon-reload >/dev/null 2>&1 || true
  if [ -n "$DELETE_DATA" ]; then
    rm -rf "${BASE:?}/data" "${BASE:?}/server.conf" "${BASE:?}/duckdns.conf" "${BASE:?}/freemyip.conf"
    rmdir "$BASE" 2>/dev/null || true
    userdel "$WHO" >/dev/null 2>&1 || true
    say 'The server and its data are gone.'
  else say 'The server is removed. To go on with its data, run this setup again.'; fi
}

here() {
  check_system
  if ! installed; then
    case "$ACTION" in '' | install) offer_backup; install_server; return ;; *) fail 'There is no CaelisLux server on this system.' ;; esac
  fi
  if [ -z "$ACTION" ] && [ -n "$RESTORE" ]; then ACTION=restore; fi
  if [ -z "$ACTION" ] && [ -n "$ADDRESS$OPEN_PORT" ]; then ACTION=address; fi
  if [ -z "$ACTION" ] && [ -n "$YES" ]; then ACTION=update; fi
  if [ -z "$ACTION" ]; then
    local choice version first number=0 actions=() titles=()
    version="$(installed_version)"
    if newer "$VERSION" "$version"; then first="Update to $VERSION"; else first="Put the files of $VERSION in place again"; fi
    say "The CaelisLux server $version is installed here."
    actions=(update address owner-link) titles=("$first" 'Let friends in from outside, or change the address for that' 'Make a new owner link')
    # On Proxmox, the setup outside of the container does this: a backup in here would be lost together with it.
    [ -n "$OWN_CONTAINER" ] || { actions+=(backup restore) titles+=('Make a backup' 'Restore a backup'); }
    actions+=(remove nothing) titles+=('Remove the server' 'Nothing')
    say
    for number in "${!actions[@]}"; do say "  $((number + 1))) ${titles[number]}"; done
    say
    CHOICES="${#actions[@]}"
    ask choice 'What would you like to do?' "$CHOICES" check_choice
    ACTION="${actions[choice - 1]}"
  fi
  case "$ACTION" in
    install) fail 'There is a CaelisLux server on this system already. Use --update.' ;;
    update) update_server ;;
    address) change_outside ;;
    owner-link) new_owner_link ;;
    backup) make_backup ;;
    restore) restore_backup ;;
    remove) remove_server ;;
  esac
}

# ---- Proxmox ----

# Which storage has the most free space for this kind of content: "name free-GB".
roomiest() { pvesm status --content "$1" 2>/dev/null | awk 'NR > 1 && $3 == "active" && $6 + 0 > most { most = $6 + 0; name = $1 } END { if (name) printf "%s %d\n", name, most / 1048576 }'; }
free_at() { pvesm status --content rootdir 2>/dev/null | awk -v name="$1" 'NR > 1 && $1 == name && $3 == "active" { printf "%d\n", $6 / 1048576 }'; }

check_container() {
  [[ "$1" =~ ^[1-9][0-9]{2,8}$ ]] || { echo 'Container numbers start at 100.'; return 1; }
  pvesh get /cluster/nextid --vmid "$1" >/dev/null 2>&1 || { echo "Number $1 is already used."; return 1; }
}
check_place() { [ -n "$(free_at "$1")" ] || { echo "Proxmox can’t keep containers in “$1”."; return 1; }; }
check_ip() {
  [ "$1" = automatic ] && return 0
  local number
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || { echo 'Enter an address such as 192.168.1.50, or “automatic”.'; return 1; }
  for number in "${BASH_REMATCH[@]:1}"; do [ "$((10#$number))" -le 255 ] || { echo 'This address doesn’t exist.'; return 1; }; done
  # Most home networks look like 192.168.1.x. There, a wrong beginning is a typo.
  if [ "$PREFIX" = 24 ] && [ "${1%.*}" != "${HOST_IP%.*}" ]; then echo "Addresses in your network start with ${HOST_IP%.*}."; return 1; fi
  if [ "$1" = "$HOST_IP" ] || [ "$1" = "$GATEWAY" ] || ping -c 1 -W 1 "$1" >/dev/null 2>&1; then echo "$1 is already used by another device."; return 1; fi
}

find_network() {
  local route
  route="$(ip -4 route show default | head -n 1)"
  GATEWAY="$(awk '{ for (i = 1; i < NF; i++) if ($i == "via") print $(i + 1) }' <<<"$route")"
  BRIDGE="$(awk '{ for (i = 1; i < NF; i++) if ($i == "dev") print $(i + 1) }' <<<"$route")"
  case "$BRIDGE" in vmbr*) ;; *) fail 'The network of this Proxmox isn’t set up in the usual way (no vmbr bridge). Make a Debian container yourself and run this setup inside it.' ;; esac
  local own
  own="$(ip -4 -o addr show dev "$BRIDGE" | awk '{ print $4; exit }')"
  HOST_IP="${own%/*}" PREFIX="${own#*/}"
}

our_containers() {
  local id
  for id in $(pct list | awk 'NR > 1 { print $1 }'); do
    if pct config "$id" | grep -E '^tags:.*(^|[^a-z0-9-])caelislux($|[^a-z0-9-])' >/dev/null; then say "$id"; fi
  done
}

# Runs this same setup inside a container.
inside() {
  local id="$1" result=0
  shift
  local options=(--own-container)
  quiet pct push "$id" "$SELF" /root/caelislux-setup.sh --perms 0700 || fail "The setup could not be copied into container $id."
  if [ -n "$TOKEN" ]; then
    # In a file, because everyone on this system can see the options of a running program.
    say "$TOKEN" >"$WORK/token"
    quiet pct push "$id" "$WORK/token" /root/caelislux-token --perms 0600 || fail "The token could not be copied into container $id."
    options+=(--token-file /root/caelislux-token)
  fi
  if [ -n "$RESTORE" ]; then
    step "Copying the backup into container $id"
    quiet pct push "$id" "$RESTORE" /root/caelislux-restore.caelisbackup --perms 0600 || {
      pct exec "$id" -- rm -f /root/caelislux-setup.sh /root/caelislux-restore.caelisbackup || true
      fail "The backup could not be copied into container $id. Does it have enough space?"
    }
    options+=(--restore /root/caelislux-restore.caelisbackup)
  fi
  if [ -n "$PASSWORD" ]; then
    (umask 077 && say "$PASSWORD" >"$WORK/password")
    quiet pct push "$id" "$WORK/password" /root/caelislux-password --perms 0600 || fail "The password could not be copied into container $id."
    options+=(--password-file /root/caelislux-password)
  fi
  pct exec "$id" -- bash /root/caelislux-setup.sh "${options[@]}" "$@" || result=$?
  pct exec "$id" -- rm -f /root/caelislux-setup.sh /root/caelislux-token /root/caelislux-password /root/caelislux-restore.caelisbackup || true
  return "$result"
}

container_steps() {
  local debian=12 major templates template store
  major="$(pveversion | sed -nE 's|^pve-manager/([0-9]+).*|\1|p')"
  if [ "${major:-0}" -ge 9 ]; then debian=13; fi
  store="$(roomiest vztmpl)"
  store="${store% *}"
  [ -n "$store" ] || fail 'Proxmox has no storage for container templates. Switch on “Container template” for one of them under Datacenter → Storage.'
  step "Getting Debian $debian from Proxmox"
  quiet pveam update || true
  templates="$(pveam available --section system | awk '{ print $2 }')"
  template="$(grep -E "^debian-$debian-standard_.*_amd64\.tar" <<<"$templates" | sort -V | tail -n 1 || true)"
  [ -n "$template" ] || fail "Proxmox doesn’t offer Debian $debian right now. Is it connected to the Internet?"
  if ! pveam list "$store" | grep -F "/$template" >/dev/null; then quiet pveam download "$store" "$template" || fail 'Debian could not be downloaded.'; fi

  step "Making container $CONTAINER"
  local net="name=eth0,bridge=$BRIDGE,ip=dhcp"
  [ "$IP" = automatic ] || net="name=eth0,bridge=$BRIDGE,ip=$IP/$PREFIX,gw=$GATEWAY"
  quiet pct create "$CONTAINER" "$store:vztmpl/$template" --hostname "$HOSTNAME_WISH" --ostype debian --unprivileged 1 --features nesting=1 \
    --cores 2 --memory 1024 --swap 512 --rootfs "$PLACE:$DISK" --net0 "$net" --onboot 1 --timezone host --tags caelislux --description 'CaelisLux server' ||
    fail 'Proxmox could not make the container.'
  touch "$WORK/created"
  quiet pct start "$CONTAINER" || fail 'The container doesn’t start.'
  quiet pct exec "$CONTAINER" -- bash -c 'for i in $(seq 60); do getent hosts deb.debian.org >/dev/null && exit 0; sleep 1; done; exit 1' ||
    fail 'The container has no Internet access.'
  local options=(--inside --yes --storage "$STORAGE" --port "$PORT")
  [ -n "$RESTORE" ] || options+=(--name "$NAME")
  [ -z "$ADDRESS" ] || options+=(--address "$ADDRESS")
  [ -z "$OPEN_PORT" ] || options+=(--open-port)
  inside "$CONTAINER" "${options[@]}"
}

new_container() {
  local best next free backups extra=0
  find_network
  best="$(roomiest rootdir)"
  [ -n "$best" ] || fail 'Proxmox has no storage for containers.'
  backups="$(roomiest backup)"
  if [ -z "$backups" ]; then BACKUP=''; fi
  next="$(pvesh get /cluster/nextid | tr -cd '0-9')"
  offer_backup
  if [ -n "$RESTORE" ]; then
    command -v xz >/dev/null || fail 'Opening a backup needs xz. Install it with: apt install xz-utils. Nothing was changed.'
    read_backup
    extra="$(about size)"
  else ask_about_server; fi
  CONTAINER="${CONTAINER:-$next}" HOSTNAME_WISH="${HOSTNAME_WISH:-caelislux}" IP="${IP:-automatic}" PLACE="${PLACE:-${best% *}}"
  local check problem
  for check in "check_container $CONTAINER" "check_hostname $HOSTNAME_WISH" "check_ip $IP" "check_place $PLACE"; do
    problem="$(${check% *} "${check#* }")" || fail "$problem Nothing was changed."
  done
  if [ -z "$STORAGE" ]; then
    # 20 GB for files, or what is there on a small drive.
    free="$(free_at "$PLACE")"
    if [ "$free" -ge 32 ]; then STORAGE=20; elif [ "$free" -ge 17 ]; then STORAGE="$((free - 12))"; else STORAGE=5; fi
  fi
  while :; do
    DISK="$((STORAGE + 12 + extra))" # a backup needs room twice while it is unpacked
    free="$(free_at "$PLACE")"
    say
    if [ "$free" -ge "$DISK" ]; then
      say "${BOLD}This is what will be made:${PLAIN}"
      say "  Container   $CONTAINER, called $HOSTNAME_WISH, with Debian"
      say "  Disk        $DISK GB in $PLACE ($free GB free)"
      [ "$IP" = automatic ] || say "  Network     $IP"
      say "  Server      “$NAME”, up to $STORAGE GB for files, port $PORT"
      if [ -n "$BACKUP" ]; then say "  Backup      every Sunday at 3:00 to ${backups% *}, the last 2 are kept"; else say '  Backup      none'; fi
      say 'Nothing is installed on Proxmox itself.'
      if go_on; then break; fi
    else
      problem="The container needs $DISK GB, but “$PLACE” has only $free GB free. Choose less space for files."
      [ -z "$YES" ] || fail "$problem Nothing was changed."
      warn "$problem"
    fi
    ask STORAGE 'Space for pictures and files, in GB?' "$STORAGE" check_storage
    ask PORT 'Port?' "$PORT" check_port
    ask CONTAINER 'Number of the new container?' "$CONTAINER" check_container
    ask HOSTNAME_WISH 'Name of the container?' "$HOSTNAME_WISH" check_hostname
    ask IP "Address in your home network, such as ${HOST_IP%.*}.50? With “automatic”, your router gives it one." "$IP" check_ip
    if [ "$(pvesm status --content rootdir | awk 'NR > 1 && $3 == "active"' | wc -l)" -gt 1 ]; then ask PLACE 'Where should Proxmox keep it?' "$PLACE" check_place; fi
    if [ -n "$backups" ]; then if confirm 'Back it up every week?' yes; then BACKUP=yes; else BACKUP=''; fi; fi
  done
  say
  attempt container_steps
  if [ "$WORKED" != 0 ]; then
    if [ -f "$WORK/created" ]; then
      if [ -z "$YES" ] && confirm "Something went wrong. Delete the unfinished container $CONTAINER?" yes; then
        pct stop "$CONTAINER" >/dev/null 2>&1 || true
        quiet pct destroy "$CONTAINER" --purge && say 'It is deleted.'
      else say "The unfinished container $CONTAINER is still there. You can delete it in Proxmox."; fi
    fi
    fail 'The server could not be set up.'
  fi
  drop_upload
  if [ -n "$BACKUP" ]; then
    quiet pvesh create /cluster/backup --vmid "$CONTAINER" --schedule 'sun 03:00' --storage "${backups% *}" --mode snapshot --compress zstd --prune-backups keep-last=2 --enabled 1 --comment 'CaelisLux' ||
      warn 'The weekly backup could not be set up. You can add it in Proxmox under Datacenter → Backup.'
  fi
  say
  say "${DIM}The server is in container $CONTAINER. To update or change it later, run this setup again.${PLAIN}"
}

proxmox() {
  local ids id count=0 choice options=()
  ids="$(our_containers)"
  [ -z "$ids" ] || count="$(wc -l <<<"$ids")"
  if [ "$count" = 0 ]; then
    case "$ACTION" in '' | install | restore) new_container; return ;; *) fail 'There is no container with a CaelisLux server.' ;; esac
  fi
  if [ "$ACTION" = install ]; then new_container; return; fi
  if [ -n "$CONTAINER" ]; then
    grep -x "$CONTAINER" <<<"$ids" >/dev/null || fail "Container $CONTAINER has no CaelisLux server."
    id="$CONTAINER"
  elif [ "$count" -gt 1 ]; then fail "There are several CaelisLux servers here (containers ${ids//$'\n'/, }). Add --container and the number of the one you mean."
  else id="$ids"; fi
  if [ -z "$ACTION" ] && [ -n "$RESTORE" ]; then ACTION=restore; fi
  if [ -z "$ACTION" ] && [ -z "$YES" ] && [ -z "$ADDRESS$OPEN_PORT" ]; then
    say "There is a CaelisLux server in container $id."
    say
    say '  1) Update it or change something'
    say '  2) Make a backup'
    say '  3) Restore a backup'
    say '  4) Set up another server'
    say '  5) Nothing'
    say
    CHOICES=5
    ask choice 'What would you like to do?' 1 check_choice
    case "$choice" in 2) ACTION=backup ;; 3) ACTION=restore ;; 4) CONTAINER=''; new_container; return ;; 5) return ;; esac
    say
  fi
  case "$ACTION" in update) options+=(--update) ;; owner-link) options+=(--new-owner-link) ;; remove) options+=(--remove) ;; esac
  [ -z "$ADDRESS" ] || options+=(--address "$ADDRESS")
  [ -z "$OPEN_PORT" ] || options+=(--open-port)
  [ -z "$YES" ] || options+=(--yes)
  [ -z "$DELETE_DATA" ] || options+=(--delete-data)
  [ "$(pct status "$id")" = 'status: running' ] || fail "Container $id isn’t running. Start it first: pct start $id"
  case "$ACTION" in backup) backup_container "$id"; return ;; restore) find_backup ;; esac
  inside "$id" "${options[@]}"
  drop_upload
}

# ---- Start ----

clean_up() {
  restore_terminal
  # Interrupted in the middle of a backup: the server mustn't stay off.
  if [ -f "$WORK/stopped" ]; then systemctl start caelislux >/dev/null 2>&1 || true; fi
  rm -rf "$WORK" ${TOOLS:+"$TOOLS"}
}

main() {
  local problem
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --name | --storage | --address | --port | --container | --hostname | --ip | --place | --token-file | --duckdns-token-file | --restore | --to | --password-file) [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$1 needs a value. --help shows all options." ;;
    esac
    case "$1" in
      --name) NAME="$2"; shift ;;
      --storage) STORAGE="$2"; shift ;;
      --address) ADDRESS="$2"; shift ;;
      --port) PORT="$2" PORT_SET=yes; shift ;;
      --container) CONTAINER="$2"; shift ;;
      --hostname) HOSTNAME_WISH="$2"; shift ;;
      --ip) IP="$2"; shift ;;
      --place) PLACE="$2"; shift ;;
      --token-file | --duckdns-token-file) TOKEN_FILE="$2"; shift ;; # the second one is its name in 0.5.1
      --open-port) OPEN_PORT=yes ;;
      --no-backup) BACKUP='' ;;
      --install) ACTION=install ;;
      --update) ACTION=update ;;
      --new-owner-link) ACTION=owner-link ;;
      --remove) ACTION=remove ;;
      --delete-data) DELETE_DATA=yes ;;
      --backup) ACTION=backup ;;
      --restore) RESTORE="$2"; shift ;;
      --to) TO="$2"; shift ;;
      --password-file) PASSWORD_FILE="$2"; shift ;;
      --from-windows) FROM_WINDOWS=yes ;; # says to "Set up a server.cmd" that there is a backup to fetch
      --inside) INSIDE=yes ACTION=install ;;
      --own-container) OWN_CONTAINER=yes ;;
      --yes) YES=yes ;;
      --version) say "$VERSION"; return ;;
      --help) usage; return ;;
      *) fail "Unknown option: $1. --help shows all options." ;;
    esac
    shift
  done
  [ -f "$SELF" ] || fail 'Save this setup as a file first, and then run it with: bash <file>'
  [ -z "$NAME" ] || problem="$(check_name "$NAME")" || fail "$problem"
  [ -z "$STORAGE" ] || problem="$(check_storage "$STORAGE")" || fail "$problem"
  [ -z "$ADDRESS" ] || problem="$(check_address "$ADDRESS")" || fail "$problem"
  problem="$(check_port "$PORT")" || fail "$problem"
  if [ -n "$TOKEN_FILE" ]; then
    [ -n "$(service_of "$ADDRESS")" ] || fail '--token-file only works together with an --address such as my-server.duckdns.org or my-server.freemyip.com.'
    [ -r "$TOKEN_FILE" ] || fail "This file can’t be read: $TOKEN_FILE"
    TOKEN="$(tr -d '[:space:]' <"$TOKEN_FILE")"
    problem="$(check_token "$TOKEN" "$(service_of "$ADDRESS")")" || fail "$problem"
  fi
  if [ -n "$PASSWORD_FILE" ]; then
    [ -r "$PASSWORD_FILE" ] || fail "This file can’t be read: $PASSWORD_FILE"
    PASSWORD="$(trim "$(head -n 1 "$PASSWORD_FILE")")"
    problem="$(check_password "$PASSWORD")" || fail "$problem"
  fi
  if [ -n "$RESTORE" ]; then
    [ -r "$RESTORE" ] && [ -f "$RESTORE" ] || fail "This backup can’t be read: $RESTORE"
    RESTORE="$(readlink -f "$RESTORE")"
    UPLOADED="$FROM_WINDOWS"
    case "$ACTION" in '' | install) ;; *) fail '--restore doesn’t go together with this.' ;; esac
  fi
  [ -z "$TO" ] || [ "$ACTION" = backup ] || fail '--to only works together with --backup.'
  [ -z "$DELETE_DATA" ] || [ "$ACTION" = remove ] || fail '--delete-data only works together with --remove.'
  [ "$(id -u)" = 0 ] || fail 'This needs administrator rights. Run it as root, or put sudo in front.'
  [ "$(uname -s)" = Linux ] || fail 'This setup is made for Linux.'
  [ "$(uname -m)" = x86_64 ] || fail "This setup is made for 64-bit PCs and servers (x86_64). This one is $(uname -m)."
  if [ -z "$YES" ] && [ ! -t 0 ] && [ -z "$ROOT" ]; then fail 'Run this in a terminal, or add --yes to take the usual answers.'; fi
  umask 022 # the server's user has to read the program
  WORK="$(mktemp -d)"
  trap clean_up EXIT
  [ -n "$INSIDE$OWN_CONTAINER" ] || { say "${BOLD}CaelisLux server setup $VERSION${PLAIN}"; say; }
  check_parts
  if [ -z "$INSIDE" ] && command -v pveversion >/dev/null; then proxmox; else here; fi
}

main "$@"
exit
