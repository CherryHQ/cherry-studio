# Add observation and prompt markers after the user's startup files, preserving their ZLE and theme.
typeset -gr __cherry_token=$CHERRY_TERMINAL_TOKEN
unset CHERRY_TERMINAL_TOKEN CHERRY_TERMINAL_ZDOTDIR CHERRY_TERMINAL_ZSH_INTEGRATION
typeset -g __cherry_sequence=0
__cherry_pending=0
if (( $+functions[p10k] )); then
  typeset -g POWERLEVEL9K_TERM_SHELL_INTEGRATION=true
  builtin printf '\033]133;A;redraw=1\007'
fi
__cherry_zsh_prompt() {
  local result=$? percent=$options[promptpercent]
  emulate -L zsh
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
  local idle=
  if zmodload zsh/parameter && (( ! ${#jobstates} )); then idle=';no-jobs'; fi
  (( __cherry_sequence++ ))
  builtin printf '\033]633;Cherry;%s;%s;P;%s;%s%s\007' "$__cherry_token" "$__cherry_sequence" "$result" "$(builtin printf '%s' "$PWD" | base64 | tr -d '\r\n')" "$idle"
  if [[ $percent == on ]]; then
    local start=$'%{\e]133;A;redraw=1\a%}' input=$'%{\e]133;B\a%}'
    local continuation=$'%{\e]133;P;k=c\a%}'
    [[ $PS1 == *"$start"* ]] || PS1="$start$PS1$input"
    [[ $PS2 == *"$continuation"* ]] || PS2="$continuation$PS2$input"
  fi
}
__cherry_zsh_before_command() {
  emulate -L zsh
  (( __cherry_sequence++ ))
  builtin printf '\033]133;C\007'
  builtin printf '\033]633;Cherry;%s;%s;B;%s\007' "$__cherry_token" "$__cherry_sequence" "$(builtin printf '%s' "$1" | head -c 8193 | base64 | tr -d '\r\n')"
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd __cherry_zsh_prompt
add-zsh-hook preexec __cherry_zsh_before_command

__cherry_zsh_ready() {
  emulate -L zsh
  [[ -z $BUFFER && $PENDING == 0 && $KEYS_QUEUED_COUNT == 0 ]] || return 0
  local prompt_revision=$__cherry_sequence
  (( ++__cherry_sequence ))
  builtin printf '\033]633;Cherry;%s;%s;R;%s\007' "$__cherry_token" "$__cherry_sequence" "$prompt_revision"
}
autoload -Uz add-zle-hook-widget
add-zle-hook-widget line-init __cherry_zsh_ready
