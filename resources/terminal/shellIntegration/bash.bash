# Cherry Studio managed Bash integration. Compatible with Bash 3.2 and later.
__cherry_saved_debug_trap=
if [[ $CHERRY_TERMINAL_USER_SHELL == 1 && -r ~/.bashrc ]]; then source ~/.bashrc; fi
# Bash 3.2 hides DEBUG traps inside functions unless functrace is enabled.
# Temporarily disable functrace to keep DEBUG output out of the command substitution.
if [[ $- == *T* ]]; then
  builtin set +T
  __cherry_saved_debug_trap_raw=$(builtin trap -p DEBUG)
  builtin trap - DEBUG
  builtin set -T
else
  __cherry_saved_debug_trap_raw=$(builtin trap -p DEBUG)
  builtin trap - DEBUG
fi
if [[ -n $__cherry_saved_debug_trap_raw ]]; then
  __cherry_parse_debug_trap() {
    if [[ ${2-} == -- ]]; then
      __cherry_saved_debug_trap=${3-}
    else
      __cherry_saved_debug_trap=${2-}
    fi
  }
  builtin eval -- "__cherry_parse_debug_trap $__cherry_saved_debug_trap_raw"
  unset -f __cherry_parse_debug_trap
fi
unset __cherry_saved_debug_trap_raw
unset CHERRY_TERMINAL_USER_SHELL
__cherry_token=$CHERRY_TERMINAL_TOKEN
unset CHERRY_TERMINAL_TOKEN
readonly __cherry_token
__cherry_sequence=0
__cherry_pending=0
__cherry_at_prompt=0
__cherry_saved_prompt_commands=("${PROMPT_COMMAND[@]-}")
unset PROMPT_COMMAND
__cherry_prompt() {
  local result=$?
  if [[ $__cherry_pending == 1 ]]; then
    local challenge leftover=
    # Consume queued input through a fresh delimiter before readline or ZLE can see it.
    challenge=$(command od -An -N16 -tx1 /dev/urandom | command tr -d '[:space:]')
    [[ ${#challenge} == 32 ]] || exit 1
    builtin printf '\033]633;Cherry;%s;%s;D;%s\007' "$__cherry_token" "$__cherry_sequence" "$challenge"
    while [[ $leftover != "$challenge" ]]; do
      IFS= builtin read -r -s -t 10 leftover </dev/tty || exit 1
    done
    __cherry_pending=0
  fi
  __cherry_at_prompt=0
  local hook
  for hook in "${__cherry_saved_prompt_commands[@]}"; do if [[ -n $hook ]]; then eval "$hook"; fi; done
  __cherry_sequence=$((__cherry_sequence + 1))
  local cwd=$PWD
  case $OSTYPE in msys*|cygwin*) cwd=$(cygpath -w -- "$PWD");; esac
  # Readline can list a self-insert key and a longer binding starting with that same key.
  local bindings macros accept=
  if bindings=$(builtin bind -p 2>/dev/null) &&
     macros=$(builtin bind -s 2>/dev/null) && [[ -z $macros ]] &&
     LC_ALL=C command awk '
       /^"([ -~]|\\["\\])": self-insert$/ { printable++; next }
       /^"\\C-[jm]": accept-line$/ { enter++; next }
       /^"[ -~]/ && !/^"\\[^"\\]/ { prefix=1 }
       END { exit (prefix || printable != 95 || enter != 2) }
     ' <<< "$bindings"; then
    accept=';accept-line'
  fi
  local jobs_list idle=
  if jobs_list=$(builtin jobs -pr && builtin jobs -ps) && [[ -z $jobs_list ]]; then idle=';no-jobs'; fi
  printf '\033]633;Cherry;%s;%s;P;%s;%s%s%s\007' "$__cherry_token" "$__cherry_sequence" "$result" "$(printf '%s' "$cwd" | base64 | tr -d '\r\n')" "$accept" "$idle"
  __cherry_at_prompt=1
}
__cherry_restore_status() {
  return "$1"
}
__cherry_before_command() {
  local __cherry_rc=$?
  local __cherry_last_arg=${1-}
  if [[ $BASH_COMMAND == __cherry_prompt || ${FUNCNAME[1]-} == __cherry_prompt ]]; then
    return 0
  fi
  if [[ $__cherry_at_prompt == 1 ]]; then
    __cherry_at_prompt=0
    __cherry_sequence=$((__cherry_sequence + 1))
    builtin printf '\033]633;Cherry;%s;%s;B\007' "$__cherry_token" "$__cherry_sequence"
  fi
  if [[ -n $__cherry_saved_debug_trap ]]; then
    local __cherry_trap_rc=0
    # Both branches preserve $? and $_ for the trap without triggering errexit.
    if __cherry_restore_status "$__cherry_rc" "$__cherry_last_arg"; then
      command eval -- "$__cherry_saved_debug_trap" || __cherry_trap_rc=$?
    else
      command eval -- "$__cherry_saved_debug_trap" || __cherry_trap_rc=$?
    fi
    if builtin shopt -q extdebug; then
      return "$__cherry_trap_rc"
    fi
  fi
  return 0
}
PROMPT_COMMAND=__cherry_prompt
if [[ -n $__cherry_saved_debug_trap ]]; then
  builtin trap '__cherry_before_command "$_"' DEBUG
else
  builtin trap '__cherry_before_command' DEBUG
fi
