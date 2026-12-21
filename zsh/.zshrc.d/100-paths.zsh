#
#	010-paths.zsh
#		Homebrew setup and PATH configuration
#

# ----- homebrew
# check arch to determine place of homebrew
if [[ "$OSTYPE" = darwin* ]]; then
	if [[ "$(uname -m)" = "arm64" ]]; then
		export BIN_HOMEBREW="/opt/homebrew/bin/brew"
	elif [[ "$(uname -m)" = "x86_64" ]]; then
		export BIN_HOMEBREW="/usr/local/bin/brew"
	fi
	alias brew="$BIN_HOMEBREW"

	# Set up Homebrew environment early (needed for sheldon and other tools)
	unset HOMEBREW_SHELLENV_PREFIX # dirty hack to prevent duplicate PATH entries
	eval $($BIN_HOMEBREW shellenv)

	# Load homebrew completions early to avoid conflicts
	# Cache brew prefix to avoid multiple calls
	local brew_prefix="$($BIN_HOMEBREW --prefix)"
	if [[ -d "$brew_prefix/share/zsh/site-functions" ]]; then
		FPATH="$brew_prefix/share/zsh/site-functions:${FPATH}"
	fi
fi

# Add ~/.local/bin to PATH
if [[ -d "$HOME/.local/bin" ]]; then
	typeset -U path PATH
	path=($path "$HOME/.local/bin")
fi

# ----- パス
typeset -U path PATH
# Add paths only if they exist
[[ -d "$HOME/.deno/bin" ]] && path=("$HOME/.deno/bin" $path)
[[ -n "$GOPATH" && -d "$GOPATH/bin" ]] && path=($path "$GOPATH/bin")
[[ -d "$HOME/.cargo/bin" ]] && path=($path "$HOME/.cargo/bin")
[[ -d "/snap/bin" ]] && path=($path "/snap/bin")
[[ -d "$HOME/bin" ]] && path=($path "$HOME/bin")
[[ -d "/opt/homebrew/opt/libpq/bin" ]] && path=($path "/opt/homebrew/opt/libpq/bin")
[[ -d "$HOME/Library/TinyTeX/bin/universal-darwin" ]] && path=("$HOME/Library/TinyTeX/bin/universal-darwin" $path)

# swiftly (Swift toolchain manager, brew install swiftly): puts ~/.swiftly/bin (swift の proxy) を先頭に置く。
# `swiftly init` は .zprofile に `. ~/.swiftly/env.sh` を追記してくるが、それは削除済み。
# Xcode / xcodebuild / xcrun swift は影響を受けない。既定を Xcode に戻すには `swiftly use xcode`。
# swiftly の swift はスクリプト実行時に Apple のフレームワーク (EventKit など) をリンクしないので、
# Apple のフレームワークを使う Swift スクリプトの shebang は `#!/usr/bin/env -S xcrun swift` にする。
[[ -r "$HOME/.swiftly/env.sh" ]] && source "$HOME/.swiftly/env.sh"

# uutils coreutils (unprefixed names) as a last resort: only fills in commands
# missing from macOS/Homebrew (timeout, tac, shuf, nproc, ...). Keep it last.
if [[ "$OSTYPE" = darwin* ]]; then
	uutils_bin="$HOMEBREW_PREFIX/opt/uutils-coreutils/libexec/uubin"
	[[ -d "$uutils_bin" ]] && path=($path "$uutils_bin")
	unset uutils_bin
fi

# Re-activate mise so its tool paths win over Homebrew (which prepends above).
# Strip existing mise install paths first, because `typeset -U` would otherwise
# keep their original (now-later) position when activate tries to prepend them.
if command -v mise &> /dev/null; then
	path=(${path:#$HOME/.local/share/mise/installs/*})
	eval "$(mise activate zsh)"
fi
