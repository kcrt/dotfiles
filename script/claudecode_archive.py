#!/usr/bin/env -S uv run
# -*- coding: utf-8 -*-
# /// script
# requires-python = ">=3.14"
# dependencies = []
# ///
"""Claude Code の会話履歴を、全文検索できるテキストにして zstd で保存する。

~/.claude/projects/<プロジェクト>/<セッションID>.jsonl (とサブエージェント・tool-results
などが入った同名フォルダ) を、会話形式のプレーンテキストに変換する。画像・PDF などの
Base64 は捨てて、`[image omitted: image/png, 1.2 MB, sha256:…]` の1行に置き換える。
API リクエストの写し・ファイル編集の履歴などの内部記録も捨てる。

出力: <archive>/<プロジェクト>/<YYYY-MM-DD>_<タイトル>_<セッションID>.txt.zst
検索: zstdgrep -r '語' <archive>   (zstdgrep は .zst を展開しながら grep する)

既定は**ドライラン** (何をするかを表示するだけ。何も書かない)。
  --write   アーカイブを書く (元のセッションより古い・無いものだけ書き直す)
  --rewrite 新しいアーカイブも含めて書き直す (変換の形式を変えたとき)
  --delete  --write に加えて、最終更新から --keep-days 日を過ぎたセッションの
            元ファイル (JSONL と同名フォルダ) を消す。消す前に、アーカイブを展開して
            いま変換し直した本文と一致することを確かめる。

--write のときは、Alloy の textfile collector 用に .prom を書く (Grafana で
「2週間アーカイブしていない」を監視するため)。memory/ フォルダには触らない。
"""

from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import json
import os
import re
import shutil
import sys
import time
from collections.abc import Iterator
from compression import zstd
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

# Shared helpers next to this script (script/lib/). uv run puts the script's own
# directory on sys.path, so no path juggling is needed.
from lib.humanize import human as human_size

DEFAULT_SOURCE = Path.home() / ".claude" / "projects"
DEFAULT_ARCHIVE = Path("/Users/kcrt/backup/claudecode_talk")
DEFAULT_PROM = Path("/opt/homebrew/var/lib/node_exporter/textfile/claudecode_archive.prom")
DEFAULT_KEEP_DAYS = 30
ZSTD_LEVEL = 12  # -19 との差は約8%で速さを優先。溜まったら xz に詰め直す想定
# 書きかけのセッションを消さないよう、これより新しく更新されたものは対象外にする
ACTIVE_GRACE_SECONDS = 3600

SESSION_STEM = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
LONG_BASE64 = re.compile(r"[A-Za-z0-9+/]{2000,}={0,2}")
TEXT_SUFFIXES = {".txt", ".json", ".jsonl", ".md", ".js", ".ts", ".py", ".sh", ".log", ".csv", ".html", ".xml", ".yaml", ".yml"}
# 会話の中身ではない内部記録 (捨てる)
SKIPPED_RECORD_TYPES = {
    "api-request", "api-request-blob", "api-request-shape", "file-history-snapshot",
    "file-history-delta", "mode", "permission-mode", "atis-latch", "bridge-session",
    "session-owner", "last-prompt", "tools-used", "cost-state", "queue-operation",
    "agent-setting", "attachment",
}


# ---------------------------------------------------------------- 変換

def describe_base64(data: str, media_type: str) -> str:
    try:
        decoded_size = len(base64.b64decode(data, validate=False))
    except binascii.Error:
        decoded_size = len(data) * 3 // 4
    digest = hashlib.sha256(data.encode("ascii", "replace")).hexdigest()[:16]
    return f"[{media_type or 'binary'} omitted: {human_size(decoded_size)}, sha256:{digest}]"


def scrub_long_base64(text: str) -> str:
    """ツールの出力などに紛れ込んだ長い Base64 を1行の説明に置き換える。"""
    return LONG_BASE64.sub(lambda match: describe_base64(match.group(0), "base64"), text)


def render_block(block: Any) -> str:
    """content 配列の1要素 (text / image / tool_use / tool_result …) を文字列にする。"""
    if isinstance(block, str):
        return scrub_long_base64(block)
    if not isinstance(block, dict):
        return scrub_long_base64(json.dumps(block, ensure_ascii=False))
    block_type = block.get("type")
    match block_type:
        case "text":
            return scrub_long_base64(block.get("text", ""))
        case "thinking":
            thinking = block.get("thinking", "").strip()
            return f"--- [thinking] ---\n{thinking}" if thinking else ""
        case "redacted_thinking":
            return ""
        case "image" | "document":
            source = block.get("source") or {}
            if source.get("type") == "base64":
                return describe_base64(source.get("data", ""), source.get("media_type", block_type))
            return f"[{block_type}: {json.dumps(source, ensure_ascii=False)[:300]}]"
        case "tool_use" | "server_tool_use":
            tool_input = json.dumps(block.get("input", {}), ensure_ascii=False, indent=1)
            return f"--- [tool: {block.get('name', '?')}] ---\n{scrub_long_base64(tool_input)}"
        case "tool_result" | "advisor_tool_result" | "web_search_tool_result" | "web_fetch_tool_result":
            content = block.get("content", "")
            parts = content if isinstance(content, list) else [content]
            body = "\n".join(filter(None, (render_block(part) for part in parts)))
            label = "tool result (error)" if block.get("is_error") else "tool result"
            return f"--- [{label}] ---\n{body}"
        case "tool_reference":
            return f"[tool reference: {block.get('tool_name', '')}]"
        case _:
            return scrub_long_base64(json.dumps(block, ensure_ascii=False))


def render_content(content: Any) -> str:
    parts = content if isinstance(content, list) else [content]
    return "\n".join(filter(None, (render_block(part) for part in parts))).strip()


def format_timestamp(raw: str | None) -> str:
    if not raw:
        return ""
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M:%S")
    except ValueError:
        return raw


@dataclass
class SessionInfo:
    titles: list[str]
    first_timestamp: str
    last_timestamp: str
    cwd: str


def render_jsonl(path: Path) -> tuple[str, SessionInfo]:
    """1つの JSONL を会話テキストにする。"""
    lines_out: list[str] = []
    info = SessionInfo(titles=[], first_timestamp="", last_timestamp="", cwd="")
    with path.open(encoding="utf-8", errors="replace") as stream:
        for raw_line in stream:
            try:
                record = json.loads(raw_line)
            except json.JSONDecodeError:
                lines_out.append(f"[unparsable line: {scrub_long_base64(raw_line.strip())[:500]}]")
                continue
            if not isinstance(record, dict):
                continue
            record_type = record.get("type")
            if record_type in ("ai-title", "custom-title"):
                title = record.get("aiTitle") or record.get("customTitle") or record.get("title")
                if title and title not in info.titles:
                    info.titles.append(title)
                continue
            if record_type in SKIPPED_RECORD_TYPES:
                continue
            timestamp = record.get("timestamp")
            if timestamp:
                info.first_timestamp = info.first_timestamp or timestamp
                info.last_timestamp = timestamp
            info.cwd = info.cwd or record.get("cwd", "")
            if record.get("isMeta"):
                continue
            match record_type:
                case "user" | "assistant":
                    message = record.get("message") or {}
                    body = render_content(message.get("content", ""))
                    if not body:
                        continue
                    is_tool_result = isinstance(message.get("content"), list) and all(
                        isinstance(b, dict) and b.get("type") == "tool_result" for b in message["content"]
                    )
                    speaker = "tool" if is_tool_result else record_type
                    lines_out.append(f"\n=== [{speaker}] {format_timestamp(timestamp)} ===\n{body}")
                case "system":
                    body = scrub_long_base64(str(record.get("content", ""))).strip()
                    if body:
                        lines_out.append(f"\n=== [system:{record.get('subtype', '')}] {format_timestamp(timestamp)} ===\n{body}")
                case _:
                    # 知らない種類は落とさずに素の JSON で残す (Base64 は除く)
                    lines_out.append(f"\n=== [{record_type}] ===\n{scrub_long_base64(json.dumps(record, ensure_ascii=False))[:20000]}")
    return "\n".join(lines_out).strip() + "\n", info


def iter_side_files(session_dir: Path) -> Iterator[Path]:
    if session_dir.is_dir():
        yield from sorted(p for p in session_dir.rglob("*") if p.is_file())


def render_session(jsonl_path: Path) -> tuple[str, SessionInfo]:
    """メインの JSONL と、同名フォルダ (サブエージェント・tool-results・workflows) をまとめて1本のテキストにする。"""
    main_text, info = render_jsonl(jsonl_path)
    session_dir = jsonl_path.with_suffix("")
    sections: list[str] = []
    for side_file in iter_side_files(session_dir):
        relative = side_file.relative_to(session_dir)
        if side_file.suffix == ".jsonl":
            sub_text, _ = render_jsonl(side_file)
            meta_path = side_file.with_suffix(".meta.json")
            meta = meta_path.read_text(encoding="utf-8", errors="replace").strip() if meta_path.exists() else ""
            sections.append(f"\n\n######## {relative} ########\n{meta}\n{sub_text}")
        elif side_file.name.endswith(".meta.json") and side_file.with_name(side_file.name.removesuffix(".meta.json") + ".jsonl").exists():
            continue
        elif side_file.suffix.lower() in TEXT_SUFFIXES:
            text = side_file.read_text(encoding="utf-8", errors="replace")
            sections.append(f"\n\n######## {relative} ########\n{scrub_long_base64(text)}")
        else:
            sections.append(f"\n\n######## {relative} ########\n[binary file omitted: {human_size(side_file.stat().st_size)}]")
    header = "\n".join([
        f"# session: {jsonl_path.stem}",
        f"# project: {info.cwd or jsonl_path.parent.name}",
        f"# title: {' / '.join(info.titles)}",
        f"# period: {format_timestamp(info.first_timestamp)} - {format_timestamp(info.last_timestamp)}",
        "",
    ])
    return header + "\n" + main_text + "".join(sections), info


# ---------------------------------------------------------------- セッションの列挙・出力先

@dataclass(frozen=True, order=True)
class Session:
    jsonl: Path

    @property
    def directory(self) -> Path:
        return self.jsonl.with_suffix("")

    @property
    def project(self) -> str:
        return self.jsonl.parent.name

    def last_modified(self) -> float:
        times = [self.jsonl.stat().st_mtime]
        times += [p.stat().st_mtime for p in iter_side_files(self.directory)]
        return max(times)

    def source_bytes(self) -> int:
        return self.jsonl.stat().st_size + sum(p.stat().st_size for p in iter_side_files(self.directory))


def find_sessions(source: Path) -> list[Session]:
    return sorted(
        Session(path) for project in source.iterdir() if project.is_dir()
        for path in project.glob("*.jsonl") if SESSION_STEM.match(path.stem)
    ) if source.is_dir() else []


def safe_filename_part(text: str, limit: int = 60) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\s\x00-\x1f]+', "_", text).strip("._")
    return cleaned[:limit]


def existing_archive(archive_root: Path, session: Session) -> Path | None:
    matches = sorted((archive_root / session.project).glob(f"*{session.jsonl.stem}.txt.zst"))
    return matches[-1] if matches else None


def archive_path_for(archive_root: Path, session: Session, info: SessionInfo) -> Path:
    date = format_timestamp(info.first_timestamp)[:10] or datetime.fromtimestamp(session.jsonl.stat().st_mtime).strftime("%Y-%m-%d")
    title = safe_filename_part(info.titles[-1]) if info.titles else ""
    name = "_".join(filter(None, [date, title, session.jsonl.stem])) + ".txt.zst"
    return archive_root / session.project / name


# ---------------------------------------------------------------- 1セッションの処理

@dataclass
class Result:
    session: str
    action: str  # "skip" / "write" / "would-write"
    deleted: bool
    source_bytes: int
    archive_bytes: int
    archive_path: str
    old_enough_to_delete: bool = False
    error: str = ""


def process_session(session: Session, archive_root: Path, write: bool, delete: bool, keep_days: int, now: float,
                    rewrite: bool = False) -> Result:
    source_bytes = session.source_bytes()
    last_modified = session.last_modified()
    current = existing_archive(archive_root, session)
    up_to_date = not rewrite and current is not None and current.stat().st_mtime >= last_modified
    is_old = now - last_modified > keep_days * 86400
    is_active = now - last_modified < ACTIVE_GRACE_SECONDS
    try:
        text: str | None = None
        if up_to_date:
            action, target = "skip", current
        else:
            text, info = render_session(session.jsonl)
            target = archive_path_for(archive_root, session, info)
            action = "write" if write else "would-write"
            if write:
                compressed = zstd.compress(text.encode("utf-8"), level=ZSTD_LEVEL)
                target.parent.mkdir(parents=True, exist_ok=True)
                temporary = target.with_name(target.name + ".tmp")
                temporary.write_bytes(compressed)
                os.replace(temporary, target)
                if current is not None and current != target:
                    current.unlink()  # タイトルが変わって名前が変わった古い版
        assert target is not None
        archive_bytes = target.stat().st_size if target.exists() else 0
        deleted = False
        old_enough = is_old and not is_active
        if delete and old_enough:
            # 消す前に、アーカイブの中身がいま変換し直した本文と一致することを確かめる
            expected = text if text is not None else render_session(session.jsonl)[0]
            stored = zstd.decompress(target.read_bytes()).decode("utf-8")
            if stored != expected:
                return Result(session.jsonl.stem, action, False, source_bytes, archive_bytes, str(target), old_enough,
                              "archive does not match the source; not deleted")
            session.jsonl.unlink()
            if session.directory.is_dir():
                shutil.rmtree(session.directory)
            deleted = True
        return Result(session.jsonl.stem, action, deleted, source_bytes, archive_bytes, str(target), old_enough)
    except Exception as error:  # 1件の失敗で全体を止めない
        return Result(session.jsonl.stem, "error", False, source_bytes, 0, "", f"{type(error).__name__}: {error}")


def write_prom(prom_path: Path, success: bool, started: float, results: list[Result], archive_root: Path) -> None:
    archive_bytes = sum(p.stat().st_size for p in archive_root.rglob("*.txt.zst")) if archive_root.is_dir() else 0
    metrics = [
        ("claudecode_archive_last_run_timestamp_seconds", "Unix time claudecode_archive.py --write last finished.", int(time.time())),
        ("claudecode_archive_success", "Whether every session of the last run was archived without error.", int(success)),
        ("claudecode_archive_duration_seconds", "Wall time of the last run.", int(time.time() - started)),
        ("claudecode_archive_bytes", "Total size of the archive directory.", archive_bytes),
    ]
    if success:
        metrics.append(("claudecode_archive_last_success_timestamp_seconds", "Unix time of the last run without errors.", int(time.time())))
    elif prom_path.exists():
        previous = re.search(r"^claudecode_archive_last_success_timestamp_seconds (\d+)", prom_path.read_text(), re.M)
        if previous:
            metrics.append(("claudecode_archive_last_success_timestamp_seconds", "Unix time of the last run without errors.", int(previous.group(1))))
    body = "".join(f"# HELP {name} {help_text}\n# TYPE {name} gauge\n{name} {value}\n" for name, help_text, value in metrics)
    prom_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = prom_path.with_name(prom_path.name + ".tmp")
    temporary.write_text(body)
    os.replace(temporary, prom_path)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE, help=f"Claude Code のプロジェクトフォルダ (既定 {DEFAULT_SOURCE})")
    parser.add_argument("--archive", type=Path, default=DEFAULT_ARCHIVE, help=f"アーカイブの置き場所 (既定 {DEFAULT_ARCHIVE})")
    parser.add_argument("--prom", type=Path, default=DEFAULT_PROM, help=f"監視用の .prom (既定 {DEFAULT_PROM})")
    parser.add_argument("--keep-days", type=int, default=DEFAULT_KEEP_DAYS, help=f"--delete で元ファイルを残す日数 (既定 {DEFAULT_KEEP_DAYS})")
    parser.add_argument("--write", action="store_true", help="アーカイブを書く (無ければドライラン)")
    parser.add_argument("--delete", action="store_true", help="--keep-days を過ぎた元ファイルを、照合してから消す (--write が要る)")
    parser.add_argument("--rewrite", action="store_true", help="新しいアーカイブも含めて全部書き直す (変換の形式を変えたとき)")
    parser.add_argument("--jobs", type=int, default=max(1, (os.cpu_count() or 2) - 2), help="並列数")
    parser.add_argument("--show", metavar="SESSION_JSONL", type=Path, help="1セッションを変換して標準出力に出すだけ (確認用)")
    args = parser.parse_args()

    if args.show:
        sys.stdout.write(render_session(args.show)[0])
        return 0
    if args.delete and not args.write:
        parser.error("--delete には --write が要る")

    started = time.time()
    sessions = find_sessions(args.source)
    print(f"{len(sessions)} sessions in {args.source}", file=sys.stderr)
    with ProcessPoolExecutor(max_workers=args.jobs) as pool:
        futures = [pool.submit(process_session, s, args.archive, args.write, args.delete, args.keep_days, started, args.rewrite) for s in sessions]
        results: list[Result] = []
        for index, future in enumerate(futures, 1):
            results.append(future.result())
            if index % 100 == 0:
                print(f"  {index}/{len(sessions)}", file=sys.stderr)

    errors = [r for r in results if r.error]
    for result in errors:
        print(f"ERROR {result.session}: {result.error}", file=sys.stderr)
    old = [r for r in results if r.old_enough_to_delete]
    print(f"older than {args.keep_days} days (deleted with --delete): {len(old)} sessions, {human_size(sum(r.source_bytes for r in old))}")
    written = [r for r in results if r.action in ("write", "would-write")]
    deleted = [r for r in results if r.deleted]
    print(
        f"{'wrote' if args.write else 'would write'} {len(written)} archives "
        f"(source {human_size(sum(r.source_bytes for r in written))} -> "
        f"{human_size(sum(r.archive_bytes for r in written)) if args.write else '?'}), "
        f"skipped {sum(r.action == 'skip' for r in results)} up-to-date, "
        f"deleted {len(deleted)} sources ({human_size(sum(r.source_bytes for r in deleted))}), "
        f"errors {len(errors)}"
    )
    if args.write:
        write_prom(args.prom, not errors, started, results, args.archive)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
