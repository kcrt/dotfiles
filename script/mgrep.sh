#!/usr/bin/env zsh

#===============================================================================
#
#          FILE:  mgrep.sh
#
#   DESCRIPTION:  grep with cmigemo
#
#===============================================================================

if [ $# -eq 0 ]; then
	echo "example: ls | mgrep misoshiru" 
	echo "which is to grep -E (ﾐｿｼﾙ|ミソシル|味噌汁|みそしる|ｍｉｓｏｓｈｉｒｕ|misoshiru)"
	exit
elif [ $# -eq 1 ]; then
	# The dictionary location differs by platform and cmigemo version
	# (Homebrew cmigemo 1.8.0 moved it from share/migemo to share/cmigemo).
	dict=""
	for candidate in \
		/opt/homebrew/share/cmigemo/utf-8/migemo-dict \
		/opt/homebrew/share/migemo/utf-8/migemo-dict \
		/usr/local/share/cmigemo/utf-8/migemo-dict \
		/usr/local/share/migemo/utf-8/migemo-dict \
		/usr/share/cmigemo/utf-8/migemo-dict; do
		if [ -f "$candidate" ]; then
			dict="$candidate"
			break
		fi
	done
	if [ -z "$dict" ]; then
		echo "mgrep: migemo-dict not found" >&2
		exit 1
	fi
	pattern=$(cmigemo -d "$dict" -w "$1")
	if [ "$(uname)" = "Darwin" ]; then
		iconv -c -f UTF-8-MAC -t UTF-8 | grep --color=auto -E "$pattern"
	else
		grep --color=auto -E "$pattern"
	fi
fi


