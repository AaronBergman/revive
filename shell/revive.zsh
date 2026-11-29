# revive: the zsh side of ~/revive (Cursor terminal snapshot + restore).
#  - Records this terminal's cwd, venv/conda env and the command running right now (as typed) in
#    ~/.revive/shells/<pid>.json, and every command typed here in <pid>.hist, for the extension.
#  - In a terminal the extension is reviving (REVIVE_RESTORE=<plan file>), sources that plan just
#    before the first prompt: old scrollback, a "what was going on" banner, cd, venv, this
#    terminal's history, then resumes Claude Code (or pre-fills the command that was killed).
# Sourced from ~/.zshrc. Inert outside Cursor/VS Code terminals. REVIVE_OFF=1 disables it.

[[ -o interactive ]] || return 0
[[ -n ${REVIVE_OFF-} ]] && return 0
[[ ${TERM_PROGRAM-} == vscode || -n ${REVIVE_RESTORE-} ]] || return 0
(( ${+_revive_loaded} )) && return 0
typeset -g _revive_loaded=1

zmodload zsh/datetime 2>/dev/null
typeset -g _revive_dir="${REVIVE_HOME:-$HOME/.revive}/shells"
[[ -d $_revive_dir ]] || mkdir -p "$_revive_dir" 2>/dev/null
typeset -g _revive_state="$_revive_dir/$$.json" _revive_histf="$_revive_dir/$$.hist"
typeset -g _revive_cmd='' _revive_cmd_t=0
typeset -gi _revive_n=0
# A venv already in the environment when this shell started was inherited (e.g. from however Cursor
# was launched), not chosen in this terminal: only record one that differs from it.
typeset -g _revive_venv0=${VIRTUAL_ENV-}

_revive_json() {  # $1 -> JSON string literal in $REPLY
  local s=$1
  s=${s//\\/\\\\}; s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}; s=${s//$'\r'/\\r}; s=${s//$'\t'/\\t}
  s=${s//[[:cntrl:]]/}
  REPLY="\"$s\""
}

_revive_save() {
  local cwd venv conda cmd
  _revive_json "$PWD"; cwd=$REPLY
  if [[ ${VIRTUAL_ENV-} != $_revive_venv0 ]]; then _revive_json "${VIRTUAL_ENV-}"; else REPLY='null'; fi; venv=$REPLY
  if [[ -n ${CONDA_DEFAULT_ENV-} && ${CONDA_DEFAULT_ENV} != base ]]; then _revive_json "$CONDA_DEFAULT_ENV"; else REPLY='""'; fi; conda=$REPLY
  _revive_json "$_revive_cmd"; cmd=$REPLY
  print -r -- "{\"pid\":$$,\"tty\":\"${TTY-}\",\"cwd\":$cwd,\"venv\":$venv,\"conda\":$conda,\"cmd\":$cmd,\"cmdStart\":$_revive_cmd_t,\"ncmd\":$_revive_n,\"t\":$EPOCHSECONDS}" >| $_revive_state 2>/dev/null
}

_revive_preexec() {
  _revive_cmd=$1
  _revive_cmd_t=$EPOCHSECONDS
  (( _revive_n++ ))
  export REVIVE_NCMD=$_revive_n   # lets `revive` tell whether it was the first thing typed here
  _revive_save
  _revive_json "$1"
  print -r -- "{\"t\":$EPOCHSECONDS,\"cmd\":$REPLY}" >> $_revive_histf 2>/dev/null
}

_revive_precmd() {
  _revive_cmd='' _revive_cmd_t=0
  _revive_save
}

autoload -Uz add-zsh-hook
add-zsh-hook preexec _revive_preexec
add-zsh-hook precmd _revive_precmd

if [[ -n ${REVIVE_RESTORE-} ]]; then
  typeset -g _revive_plan=$REVIVE_RESTORE
  unset REVIVE_RESTORE   # children (and nested shells) must not replay it

  _revive_run_plan() {
    add-zsh-hook -d precmd _revive_run_plan
    typeset -g _revive_autorun=''
    # A plan runs exactly once. Cursor saves a terminal's environment and, after a restart,
    # re-creates the terminal with it, so REVIVE_RESTORE can point at a plan that already ran in an
    # earlier life of this terminal. Replaying it resumed the same Claude session a second time on
    # every restart (2, 4, 8, 16 copies; 2026-11-25). So: claim the plan by renaming it (which fails
    # if it was already used), and never run one written more than 30 minutes ago.
    local -a _revive_fresh
    _revive_fresh=( ${_revive_plan}(N.mm-30) )
    if (( $#_revive_fresh )) && command mv -f -- "$_revive_plan" "$_revive_plan.done" 2>/dev/null; then
      source "$_revive_plan.done"
    fi
    _revive_save
    if [[ -n $_revive_autorun ]]; then
      autoload -Uz add-zle-hook-widget
      zle -N _revive_autorun_widget
      add-zle-hook-widget line-init _revive_autorun_widget
    fi
  }

  # Types the resume command at the first prompt and presses Enter, exactly as if you had: it shows
  # up on the command line, in history, and Cursor's shell integration sees a normal command.
  _revive_autorun_widget() {
    add-zle-hook-widget -d line-init _revive_autorun_widget
    [[ -n $_revive_autorun ]] || return 0
    BUFFER=$_revive_autorun
    _revive_autorun=''
    zle accept-line
  }

  add-zsh-hook precmd _revive_run_plan
fi
