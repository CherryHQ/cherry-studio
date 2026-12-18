# Cherry Studio managed Bash integration. Compatible with Bash 3.2 and later.
if [[ $CHERRY_TERMINAL_USER_SHELL == 1 && -r ~/.bashrc ]]; then source ~/.bashrc; fi
unset CHERRY_TERMINAL_USER_SHELL
__cherry_token=$CHERRY_TERMINAL_TOKEN
unset CHERRY_TERMINAL_TOKEN
readonly __cherry_token
__cherry_sequence=0
__cherry_pending=0
__cherry_at_prompt=0
__cherry_saved_prompt_commands=("${PROMPT_COMMAND[@]-}")
unset PROMPT_COMMAND
__cherry_restore_status() { return "$1"; }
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
  local hook __cherry_hook_status=$result
  for hook in "${__cherry_saved_prompt_commands[@]}"; do
    if [[ -n $hook ]]; then
      # Restore $? without triggering errexit for a nonzero status.
      __cherry_restore_status "$__cherry_hook_status" && :
      eval "$hook"
      __cherry_hook_status=$?
    fi
  done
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
__cherry_before_command() {
  if [[ $__cherry_at_prompt == 1 && $BASH_COMMAND != __cherry_prompt ]]; then
    __cherry_at_prompt=0
    __cherry_sequence=$((__cherry_sequence + 1))
    printf '\033]633;Cherry;%s;%s;B\007' "$__cherry_token" "$__cherry_sequence"
  fi
}
PROMPT_COMMAND=__cherry_prompt
trap '__cherry_before_command' DEBUG
