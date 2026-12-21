#
# 703-aliases-external.zsh
#   Conditional loading of external tool aliases
#

# ============================================================================
# thefuck
# ============================================================================

# Python を brew で上げると venv の interpreter が消えて壊れることがあるので、
# 失敗したら黙って読み飛ばす (直し方: brew reinstall thefuck)
if [[ -x "$(command -v thefuck)" && -z "$THEFUCK_LOADED" ]]; then
	if thefuck_alias="$(thefuck --alias 2>/dev/null)"; then
		export THEFUCK_LOADED=1
		eval "$thefuck_alias"
	fi
	unset thefuck_alias
fi

# ============================================================================
# croc (via Docker if not installed)
# ============================================================================

if ! command -v croc &> /dev/null; then
	function croc() {
		docker run -it --rm -w "$(pwd)" -v "$(pwd):$(pwd)" thecatlady/croc "$@"
	}
fi

# ============================================================================
# dstat
# ============================================================================

if command -v dstat &> /dev/null; then
	alias dstat='sudo dstat -t -cl --top-cpu -m -d --top-io -n'
fi

# ============================================================================
# ghidra
# ============================================================================

if [[ -f "/opt/homebrew/opt/ghidra/libexec/ghidraRun" ]]; then
	alias ghidra='/opt/homebrew/opt/ghidra/libexec/ghidraRun'
fi

# ============================================================================
# lms (LM Studio CLI)
# ============================================================================

# 標準パスに symlink されない実体バイナリなので alias で解決する。
# インストーラは .zshrc に絶対パスの PATH を追記してくるが、それは削除済み。
if [[ -x "$HOME/.lmstudio/bin/lms" ]]; then
	alias lms="$HOME/.lmstudio/bin/lms"
fi

# ============================================================================
# tailscale (Tailscale.app CLI)
# ============================================================================

# Tailscale.app は CLI を PATH に置かないので、アプリ内の実体を alias で呼ぶ。
# Linux はパッケージが /usr/bin に入れるので、この alias は要らない。
if [[ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]]; then
	alias tailscale='/Applications/Tailscale.app/Contents/MacOS/Tailscale'
fi

# ============================================================================
# dsh (DeepSeek Harness) TUI
# ============================================================================

# dsh 本体に TUI は同梱されていない。@deepseek-harness-tui/dsh-tui を入れた
# プロファイル (~/.dsh/profiles/dsh-tui) を作り、それで起動する。
# 入れる: dsh plugin --profile dsh-tui add @deepseek-harness-tui/dsh-tui@<version>
if [[ -x "$HOME/.dsh/profiles/dsh-tui/node_modules/.bin/dsh-tui" ]]; then
	alias dsh-tui='dsh --profile dsh-tui'
	alias dst='dsh --profile dsh-tui'
fi
