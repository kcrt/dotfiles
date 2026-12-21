#!/usr/bin/env bash

#===============================================================================
#
#          FILE:  loudnorm_wav.sh
#         USAGE:  ./loudnorm_wav.sh <input audio/video> <output.wav>
#   DESCRIPTION:  Loudness-normalize into a 16 kHz mono WAV, ready for speech
#                 recognition. Reads the input once, writes only <output.wav>.
#  REQUIREMENTS:  ffmpeg, ffprobe
#        AUTHOR:  kcrt <kcrt@kcrt.net>
#       COMPANY:  Nanoseconds Hunter "http://www.kcrt.net"
#
#===============================================================================

set -euo pipefail

readonly TARGET_I=-16      # integrated loudness (LUFS)
readonly PEAK_LIMIT_DB=-1.5 # sample peak ceiling of the limiter (dBFS)
# A silent recording measures around -70 LUFS; raising it by 54 dB would only
# turn hiss into something the recognizer tries to read.
readonly MAX_GAIN_DB=30

usage(){
    echo "Usage: ${0##*/} <input audio/video> <output.wav>"
    echo "Decode the input to 16 kHz mono while measuring its loudness (EBU R128),"
    echo "then shift it to I=${TARGET_I} LUFS (at most +${MAX_GAIN_DB} dB) behind a ${PEAK_LIMIT_DB} dBFS limiter"
    echo "and write 16 kHz mono PCM. A recording whose peaks already hit 0 dB only"
    echo "distorts when simply made louder; the limiter is what avoids that."
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
    usage
    exit 0
fi
if [[ $# -ne 2 ]]; then
    usage >&2
    exit 1
fi

readonly SRC="$1"
readonly DEST="$2"

# The measuring pass prints its result on stderr, so it goes to a file while
# stdout carries the progress. The decoded audio waits in the same directory
# for the second pass, which therefore never reads the (often SMB) input again.
work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT
ffmpeg_log="$work_dir/ffmpeg.log"
decoded_wav="$work_dir/decoded.wav"

# Total length in microseconds, the unit of ffmpeg's out_time_us. Empty when
# ffprobe cannot tell; the progress line then shows the position alone.
total_us="$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$SRC" \
    | awk '$1 ~ /^[0-9.]+$/ { printf "%d", $1 * 1000000 }')" || total_us=""

# format_us <microseconds> -> "1:02:03" or "2:03"
format_us(){
    local -i seconds=$(( $1 / 1000000 ))
    if (( seconds >= 3600 )); then
        printf '%d:%02d:%02d' $(( seconds / 3600 )) $(( seconds % 3600 / 60 )) $(( seconds % 60 ))
    else
        printf '%d:%02d' $(( seconds / 60 )) $(( seconds % 60 ))
    fi
}

# terminal_columns -> width of the terminal the progress line is drawn on.
# maintain.sh pipes our output, so ask /dev/tty itself; 80 when there is none.
terminal_columns(){
    local columns
    columns="$(stty size 2>/dev/null </dev/tty | awk '{ print $2 }')" || columns=""
    [[ "$columns" =~ ^[1-9][0-9]*$ ]] || columns="${COLUMNS:-80}"
    [[ "$columns" =~ ^[1-9][0-9]*$ ]] || columns=80
    printf '%d' "$columns"
}

# display_width <text> -> columns it takes, counting a CJK character (3 bytes
# in UTF-8) as 2. Other multibyte characters come out a little wide, which
# only makes the truncation below err on the safe side.
display_width(){
    local text=$1 bytes
    bytes="$(LC_ALL=C; printf '%s' "${#text}")"
    printf '%d' $(( ${#text} + (bytes - ${#text}) / 2 ))
}

# fit_width <text> <columns> -> text cut down to <columns>, ending in "…" if cut
fit_width(){
    local text=$1
    local -i columns=$2
    (( columns > 0 )) || return 0
    (( $(display_width "$text") <= columns )) && { printf '%s' "$text"; return 0; }
    while [[ -n "$text" ]] && (( $(display_width "$text") > columns - 1 )); do
        text="${text%?}"
    done
    printf '%s…' "$text"
}

# show_progress <label> < ffmpeg -progress output
# Redraws one line with CR: an hours-long recorder file takes minutes per pass,
# and without it nothing tells a slow pass from a stuck one. The line is only
# redrawn when the percentage changes (or, with no known length, the minute),
# so the log maintain.sh keeps of it stays short.
# A line wider than the terminal wraps, and CR then returns only to the start
# of its last row, so every redraw used to leave a new line behind. The status
# therefore comes first and the label is cut to whatever room is left.
show_progress(){
    local label=$1 key value step last_step="" status
    local -i room
    room=$(( $(terminal_columns) - 1 ))
    while IFS='=' read -r key value; do
        [[ "$key" == out_time_us && "$value" =~ ^[0-9]+$ ]] || continue
        if [[ -n "$total_us" ]] && (( total_us > 0 )); then
            step=$(( value * 100 / total_us ))
            [[ "$step" == "$last_step" ]] && continue
            status="$(printf '[loudnorm] %3d%% (%s / %s) ' "$step" \
                "$(format_us "$value")" "$(format_us "$total_us")")"
        else
            step=$(( value / 60000000 ))
            [[ "$step" == "$last_step" ]] && continue
            status="$(printf '[loudnorm] %s ' "$(format_us "$value")")"
        fi
        printf '\r%s%s\033[K' "$(fit_width "$status" $room)" \
            "$(fit_width "$label" $(( room - ${#status} )))" >&2
        last_step=$step
    done
    [[ -z "$last_step" ]] || printf '\n' >&2
}

# Why not ffmpeg's loudnorm, which this script used until 2026-12: it measures
# true peak by resampling to 192 kHz, and its two passes over a 20-minute
# recorder MP3 took 73 s - three times as long as parakeet's transcription of
# it. Decoding plus ebur128 plus volume/alimiter takes about 2 s, and speech
# recognition has no use for true-peak accuracy.
#
# Pass 1: decode once, measure what pass 2 will scale (the 16 kHz mono mix,
# not the original stereo), and keep the decoded audio on the local disk.
# -vn is required: without it ffmpeg decodes the video too, which made the
# measuring pass over a 44-minute Zoom recording take minutes instead of ~20 s.
if ! ffmpeg -hide_banner -nostdin -nostats -progress pipe:1 -y -vn -i "$SRC" \
        -af "aformat=channel_layouts=mono:sample_rates=16000,ebur128=framelog=quiet" \
        -c:a pcm_s16le "$decoded_wav" 2>"$ffmpeg_log" \
        | show_progress "Decoding and measuring ${SRC##*/}"; then
    # The reason is in the log, which the trap is about to delete.
    tail -n 5 "$ffmpeg_log" >&2
    echo "[loudnorm] Could not decode $SRC" >&2
    exit 1
fi

# ebur128 prints its summary last; "I:" there is the integrated loudness.
input_i="$(awk '$1 == "I:" && $2 ~ /^-?[0-9.]+$/ { value = $2 } END { print value }' "$ffmpeg_log")"
if [[ -z "$input_i" ]]; then
    tail -n 5 "$ffmpeg_log" >&2
    echo "[loudnorm] Could not measure the loudness of $SRC" >&2
    exit 1
fi
gain_db="$(awk -v target="$TARGET_I" -v input="$input_i" -v max="$MAX_GAIN_DB" \
    'BEGIN { gain = target - input; if (gain > max) gain = max; printf "%.2f", gain }')"
peak_limit="$(awk -v db="$PEAK_LIMIT_DB" 'BEGIN { printf "%.4f", 10 ^ (db / 20) }')"
echo "[loudnorm] Input: I=${input_i} LUFS, gain ${gain_db} dB"

# Pass 2: alimiter's auto level (on by default) would rescale the result to
# the limit and undo the measured gain, so it is off; latency=true removes the
# lookahead delay, which would otherwise shift every subtitle timestamp.
ffmpeg -hide_banner -nostdin -nostats -progress pipe:1 -loglevel error -y -i "$decoded_wav" \
    -af "volume=${gain_db}dB,alimiter=limit=${peak_limit}:level=false:latency=true" \
    -ac 1 -ar 16000 -c:a pcm_s16le "$DEST" | show_progress "Normalizing to 16 kHz mono"
