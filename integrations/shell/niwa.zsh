# Niwa right-prompt status for zsh (safely escaped by `niwa statusline zsh`)
# Install safely via: niwa integrate shell --shell zsh --install
niwa_prompt_status() {
  RPS1="$(niwa statusline zsh 2>/dev/null)"
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd niwa_prompt_status
