# Add observation hooks after the user's startup files, without replacing their ZLE or prompt.
typeset -gr __cherry_token=$CHERRY_TERMINAL_TOKEN
unset CHERRY_TERMINAL_TOKEN CHERRY_TERMINAL_ZDOTDIR CHERRY_TERMINAL_ZSH_INTEGRATION
typeset -g __cherry_sequence=0
__cherry_drain=$CHERRY_TERMINAL_DRAIN
unset CHERRY_TERMINAL_DRAIN
__cherry_pending=0
__cherry_zsh_prompt() {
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
  emulate -L zsh
  (( __cherry_sequence++ ))
  builtin printf '\033]633;Cherry;%s;%s;P;%s;%s\007' "$__cherry_token" "$__cherry_sequence" "$result" "$(builtin printf '%s' "$PWD" | base64 | tr -d '\r\n')"
}
__cherry_zsh_before_command() {
  emulate -L zsh
  (( __cherry_sequence++ ))
  __cherry_pending=$__cherry_drain
  builtin printf '\033]633;Cherry;%s;%s;B\007' "$__cherry_token" "$__cherry_sequence"
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd __cherry_zsh_prompt
add-zsh-hook preexec __cherry_zsh_before_command
