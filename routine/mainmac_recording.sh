#!/usr/bin/env zsh

#===============================================================================
#
#          FILE:  mainmac_recording.sh
#         USAGE:  ./mainmac_recording.sh
#   DESCRIPTION:  This script is a backup utility for recorded files.
#  REQUIREMENTS:  ffmpeg, ffprobe, jq, uv
#        AUTHOR:  kcrt <kcrt@kcrt.net>
#       COMPANY:  Nanoseconds Hunter "http://www.kcrt.net"
#
#===============================================================================

source ${DOTFILES}/script/OSNotify.sh
source ${DOTFILES}/script/mainmac.sh
source ${DOTFILES}/script/format_duration.sh
# The recording directories live on an SMB share, where a plain zsh glob hands
# back names that cannot be opened again. See the file for the details.
source ${DOTFILES}/script/nfd_safe_glob.sh
autoload -Uz zmv

RECORDING_DIR=/Volumes/Private/Recording
VOICEMEMO_DIR="$RECORDING_DIR/VoiceMemo"
RECORDER_DIR="$RECORDING_DIR/Recorder"
INBOX_DIR=/nosync/RecordingToSend
# One recorder MP3 is hours long, so transcribing the whole backlog would keep
# maintain.sh busy all night. Take the oldest few and leave the rest for the
# next run. Three keeps a run within reason (parakeet does ~48x realtime, and
# normalization adds little since 2026-12) while the 657 recordings whose
# transcripts were redone in 2026-11 catch up.
RECORDER_TRANSCRIPTS_PER_RUN=3

if [[ "$1" == "--help" || "$1" == "-h" ]]; then
    echo "Usage: ${0:t} [--help]"
    echo "File the recordings waiting in \$INBOX_DIR and transcribe them:"
    echo "  <name>_<date>_<time>A0.MP3            -> \$RECORDER_DIR"
    echo "  *.m4a, prefixed with their own date   -> \$VOICEMEMO_DIR"
    echo "Everything that has no .txt beside it yet is loudness-normalized"
    echo "(script/loudnorm_wav.sh) and transcribed with parakeet-mlx (script/parakeet_srt.sh),"
    echo "at most \$RECORDER_TRANSCRIPTS_PER_RUN recorder file(s) per run - one of them"
    echo "is a whole morning of audio, so the rest waits for the next run."
    echo ""
    echo "Requires ffmpeg, ffprobe, jq, uv, the main Mac ($MAIN_MAC_HOST in script/mainmac.sh), a reachable qnap.local and the"
    echo "Private share mounted. Normally started by maintain.sh."
    exit 0
fi

# ffprobe reads the recording date, jq pulls it out of ffprobe's JSON, ffmpeg
# normalizes the loudness and uv runs the transcriber. Any of them missing used
# to turn into a pile of half-finished moves instead of a clear error.
for required_command in ffmpeg ffprobe jq uv; do
    if ! command -v "$required_command" &> /dev/null; then
        OSError "$required_command is not installed. Please install it first."
        exit 1
    fi
done

# Check if machine is the main Mac
if ! is_main_mac; then
    OSNotify "This script is intended to be run on $MAIN_MAC_HOST only."
    exit 1
fi

# Check if qnap is reachable
if ! ping -c 1 qnap.local &> /dev/null; then
    OSNotify "QNAP is not reachable. Please check your network connection."
    exit 1
fi

# A missing share used to skip everything below and still report success, which
# is the one outcome that must not happen quietly here.
if [[ ! -d "$RECORDING_DIR" ]]; then
    OSError "$RECORDING_DIR not found. Is /Volumes/Private mounted?"
    exit 1
fi

# $INBOX_DIR is local (APFS), where names survive a glob unchanged, so the two
# ingest functions below can use ordinary globs.

# The recorder names its files <something>_<date>_<time>A0.MP3; only that shape
# can be taken apart into the name we keep.
ingest_recorder_mp3(){
    local -a mp3files=("$INBOX_DIR"/*.MP3(N))
    local -a named_as_expected=("$INBOX_DIR"/*_*_*A0.MP3(N))

    echo_info "There are ${#mp3files} mp3 file(s)."
    if (( ${#named_as_expected} > 0 )); then
        zmv -v "$INBOX_DIR/*_(*)_(*)A0.MP3" "$RECORDER_DIR/\$1_\$2.MP3" \
            || count_failure "Failed to move recorder MP3 file(s) to $RECORDER_DIR."
    fi
    # Anything else stays in the inbox forever unless somebody is told about it.
    if (( ${#mp3files} > ${#named_as_expected} )); then
        count_failure "$(( ${#mp3files} - ${#named_as_expected} )) MP3 file(s) in $INBOX_DIR do not match *_*_*A0.MP3 and were left there."
    fi
}

# Voice memos arrive named after the app, not after the day they were recorded,
# so take the date out of the container metadata and put it in front.
ingest_voice_memos(){
    local -a m4afiles=("$INBOX_DIR"/*.m4a(N))
    local m4afile recording_date

    echo_info "There are ${#m4afiles} m4a file(s)."
    for m4afile in "${m4afiles[@]}"; do
        recording_date=$(ffprobe -loglevel quiet -of json -show_entries stream "$m4afile" \
            | jq -r '.streams[0].tags.creation_time' | cut -c 1-19 | sed 's/:/-/g')
        # An unreadable date would silently produce a "_name.m4a" that sorts
        # nowhere and hides the recording for good.
        if [[ -z "$recording_date" || "$recording_date" == "null" ]]; then
            count_failure "No creation_time in $m4afile, leaving it in $INBOX_DIR."
            continue
        fi
        mv -v "$m4afile" "$VOICEMEMO_DIR/${recording_date}_${m4afile:t}" \
            || count_failure "Failed to move $m4afile to $VOICEMEMO_DIR."
    done
}

# One recorder file is a whole morning of audio, and ffprobe is the only thing
# that knows this before the transcriber starts on it. Printed up front, it is
# what tells apart "this takes a quarter of an hour" from "this is stuck".
audio_duration_seconds(){
    ffprobe -loglevel quiet -of json -show_entries format=duration "$1" \
        | jq -r '.format.duration // empty'
}

# realtime_factor <audio seconds> <elapsed seconds> -> " (48x realtime)"
# Prints nothing when the audio length is unknown: the speed is there to make
# a slow run recognisable, and a made-up number would defeat that.
realtime_factor(){
    local duration=$1
    local -i elapsed=$2
    [[ "$duration" =~ '^[0-9]+(\.[0-9]+)?$' ]] || return 0
    (( elapsed > 0 )) || return 0
    printf ' (%.0fx realtime)' $(( duration / elapsed ))
}

# transcribe_directory <directory> <glob pattern> <files per run, 0 = all>
# Transcribes every file that has no .txt next to it yet.
transcribe_directory(){
    local dir=$1 pattern=$2 limit=$3
    local -a files todo=()
    local file duration work_dir normalized_wav
    local -i transcribed=0 start elapsed

    if [[ ! -d "$dir" ]]; then
        count_failure "Transcription directory not found: $dir"
        return 1
    fi

    nfd_safe_glob files "$dir" "$pattern"
    for file in "${files[@]}"; do
        [[ -e "${file:r}.txt" ]] || todo+=("$file")
    done
    if (( ${#todo} == 0 )); then
        echo_ok "$dir: all ${#files} file(s) are transcribed."
        return 0
    fi
    # $limit hands part of the work to the next run, so the size of the backlog
    # is the only thing that says whether the limit is keeping up with it.
    echo_info "$dir: ${#todo} of ${#files} file(s) left to transcribe."

    # The normalized WAV of a recorder file is several hundred MB, so it is
    # made on the local disk rather than on the SMB share, one file at a time.
    work_dir=$(mktemp -d) || { count_failure "Could not create a work directory."; return 1; }
    normalized_wav="$work_dir/normalized.wav"

    for file in "${todo[@]}"; do
        duration=$(audio_duration_seconds "$file")
        echo_info "[$(( transcribed + 1 ))/${#todo}] Transcribing ${file:t} ($(format_duration "$duration"))"
        start=$SECONDS
        # Voice memos and the recorder come in at very different levels; the
        # quiet ones lose speech without this.
        if ! "${DOTFILES}/script/loudnorm_wav.sh" "$file" "$normalized_wav"; then
            count_failure "Loudness normalization failed: $file"
            continue
        fi
        # The progress bar is drawn by rich, which draws nothing unless it
        # believes it writes to a terminal - and maintain.sh has replaced
        # stdout with a pipe. TTY_COMPATIBLE makes it draw the bar anyway,
        # which is the only progress there is while an hours-long file is
        # being transcribed.
        # The SRT goes to the local disk first, so a run cut short never leaves
        # a half transcript beside the recording (see the mv below).
        if ! TTY_COMPATIBLE=1 "${DOTFILES}/script/parakeet_srt.sh" "$normalized_wav" "$work_dir/transcript.srt"; then
            count_failure "Transcription failed: $file"
            rm -f "$normalized_wav"
            continue
        fi
        rm -f "$normalized_wav"
        # parakeet writes SRT; keeping it as .txt beside the recording is what
        # makes the next run skip this file.
        if ! mv "$work_dir/transcript.srt" "${file:r}.txt"; then
            count_failure "Transcript of $file was not written where expected."
            continue
        fi
        (( ++transcribed ))
        elapsed=$(( SECONDS - start ))
        echo_ok "[$transcribed/${#todo}] ${file:t} took $(format_duration $elapsed)$(realtime_factor "$duration" $elapsed)"
        if (( limit > 0 && transcribed >= limit )); then
            echo_info "Transcribed $transcribed file(s); $(( ${#todo} - transcribed )) wait for the next run."
            break
        fi
    done
    rm -rf "$work_dir"
    return 0
}

if [[ -d "$INBOX_DIR" ]]; then
    ingest_recorder_mp3
    ingest_voice_memos
else
    count_failure "$INBOX_DIR not found, nothing was ingested."
fi

echo_info "Starting transcription..."
transcribe_directory "$VOICEMEMO_DIR" "*.m4a" 0
transcribe_directory "$RECORDER_DIR" "*.MP3" $RECORDER_TRANSCRIPTS_PER_RUN

# Let maintain.sh's run_step know that something did not make it through.
routine_exit_status
