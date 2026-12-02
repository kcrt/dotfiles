#!/bin/zsh

# iCloud Drive のアップロード待ち (brctl status の needs-upload) の件数を出す。読み取り専用。
#   param
#       zjstatus - zjstatus のステータスバー用。0 件なら何も出さず、件数で色を変える
#   なし     - 件数だけを出す
#
# アップロードが詰まると (macOS のアップデート直後など) 件数が増え続けるので、それに気付くため。
#
# brctl status は使わない。1 回ごとに bird が CPU を 1 コア約 8 秒使う (2026-11 実測) ため。
# 代わりに bird の DB (client.db) を読み取り専用で開き、client_uploads の待ち (throttle_state != 0)
# を数える。brctl status の needs-upload の件数と一致することを確認済み (0.04 秒)。
# ⚠️ 非公開のスキーマなので macOS の更新で変わりうる。読めなければ zjstatus では何も出さない。

if [[ "$1" == "--help" || "$1" == "-h" ]]; then
    echo "Usage: $(basename "$0") [zjstatus]"
    echo "Shows the number of iCloud Drive items waiting to upload (needs-upload in brctl status)."
    echo "  zjstatus - print \" ☁ ↑N\" for the zjstatus bar, colored by count; nothing when 0."
    exit 0
fi

WARN_COUNT=30     # これ以上なら橙
ALERT_COUNT=100   # これ以上なら赤

CLIENT_DB="$HOME/Library/Application Support/CloudDocs/session/db/client.db"

count=$(sqlite3 -readonly "file:$CLIENT_DB?mode=ro" \
    "select count(*) from client_uploads where throttle_state != 0;" 2>/dev/null)

if [[ "$1" != "zjstatus" ]]; then
    if [[ -z "$count" ]]; then
        echo "cannot read $CLIENT_DB" >&2
        exit 1
    fi
    echo "$count"
    exit 0
fi

[[ -z "$count" || "$count" == 0 ]] && exit 0

if (( count >= ALERT_COUNT )); then
    echo "#[bg=#d74242,fg=#F5E0E0] ☁ ↑$count"
elif (( count >= WARN_COUNT )); then
    echo "#[fg=#D7A042] ☁ ↑$count"
else
    echo "#[fg=#eaf0f6] ☁ ↑$count"
fi
