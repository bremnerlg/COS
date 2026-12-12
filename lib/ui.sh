# shellcheck shell=bash
# ui: whiptail when available on a terminal, otherwise plain prompts. ENCY_YES=1 takes every default.
ENCY_YES=${ENCY_YES:-0}

interactive() { [ -t 0 ] && [ -t 1 ]; }   # a person at a terminal

ui_mode() {
  if [ "$ENCY_YES" = 1 ]; then echo auto
  elif interactive && have whiptail && [ "${ENCY_PLAIN:-0}" != 1 ]; then echo whiptail
  else echo plain; fi
}

ui_msg() {
  case "$(ui_mode)" in
    whiptail) whiptail --title COS --msgbox "$1" 20 76 ;;
    *) printf '\n%s\n' "$1" >&2 ;;
  esac
}

# ui_yesno QUESTION DEFAULT(y|n)
ui_yesno() {
  local q=$1 def=${2:-y} a
  case "$(ui_mode)" in
    auto) [ "$def" = y ] ;;
    whiptail) if [ "$def" = y ]; then whiptail --title COS --yesno "$q" 12 76; else whiptail --title COS --defaultno --yesno "$q" 12 76; fi ;;
    *) printf '%s [%s] ' "$q" "$([ "$def" = y ] && echo Y/n || echo y/N)" >&2; read -r a || a=""
       case "${a:-$def}" in [Yy]*) return 0 ;; *) return 1 ;; esac ;;
  esac
}

# ui_input PROMPT DEFAULT -> stdout
ui_input() {
  local a
  case "$(ui_mode)" in
    auto) echo "$2" ;;
    whiptail) whiptail --title COS --inputbox "$1" 10 76 "$2" 3>&1 1>&2 2>&3 ;;
    *) printf '%s [%s] ' "$1" "$2" >&2; read -r a || a=""; echo "${a:-$2}" ;;
  esac
}

# ui_menu PROMPT DEFAULT TAG DESC [TAG DESC...] -> chosen tag
ui_menu() {
  local p=$1 def=$2 a i; shift 2
  case "$(ui_mode)" in
    auto) echo "$def" ;;
    whiptail) whiptail --title COS --default-item "$def" --menu "$p" 22 78 12 "$@" 3>&1 1>&2 2>&3 ;;
    *) printf '\n%s\n' "$p" >&2; i=0
       while [ $# -gt 0 ]; do printf '  %-14s %s\n' "$1" "$2" >&2; shift 2; done
       printf 'choice [%s] ' "$def" >&2; read -r a || a=""; echo "${a:-$def}" ;;
  esac
}

# ui_checklist PROMPT TAG DESC on|off [...] -> chosen tags, space separated
ui_checklist() {
  local p=$1 a out=() t d s; shift
  case "$(ui_mode)" in
    auto) while [ $# -gt 0 ]; do [ "$3" = on ] && out+=("$1"); shift 3; done; echo "${out[*]:-}" ;;
    whiptail) whiptail --title COS --separate-output --checklist "$p" 22 78 12 "$@" 3>&1 1>&2 2>&3 | tr '\n' ' ' ;;
    *) printf '\n%s\n' "$p" >&2
       while [ $# -gt 0 ]; do t=$1 d=$2 s=$3; shift 3
         printf '  [%s] %-14s %s  include? [%s] ' "$([ "$s" = on ] && echo x || echo ' ')" "$t" "$d" "$([ "$s" = on ] && echo Y/n || echo y/N)" >&2
         read -r a || a=""; case "${a:-$([ "$s" = on ] && echo y || echo n)}" in [Yy]*) out+=("$t") ;; esac
       done; echo "${out[*]:-}" ;;
  esac
}

# ui_radio PROMPT DEFAULT TAG DESC [...] -> chosen tag: one choice, shown as a radio list
ui_radio() {
  local p=$1 def=$2 args=(); shift 2
  case "$(ui_mode)" in
    whiptail) while [ $# -gt 0 ]; do args+=("$1" "$2" "$([ "$1" = "$def" ] && echo on || echo off)"); shift 2; done
              whiptail --title COS --radiolist "$p" 22 78 12 "${args[@]}" 3>&1 1>&2 2>&3 ;;
    *) ui_menu "$p" "$def" "$@" ;;
  esac
}

# ensure_tui: the setup screens need whiptail; offer to install it before the first question
ensure_tui() {
  local fam cmd pkg
  [ "$(ui_mode)" = plain ] && interactive && [ "${ENCY_PLAIN:-0}" != 1 ] || return 0
  fam=$(os_family); cmd=$(pkg_cmd "$fam") || return 0
  case "$fam" in debian) pkg=whiptail ;; arch) pkg=libnewt ;; *) pkg=newt ;; esac
  ui_yesno "The setup screens need whiptail. Install it now (sudo $cmd $pkg)? No = plain questions" y || return 0
  pkg_ensure "the setup screens" "$pkg" || warn "whiptail was not installed; using plain questions"
}
