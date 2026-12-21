#!/usr/bin/env -S uv run
# -*- coding: utf-8 -*-
# /// script
# requires-python = ">=3.14"
# dependencies = [
#     "pyobjc-framework-Quartz",
#     "pyobjc-framework-ApplicationServices",
# ]
# ///
"""macOS の GUI を外から操作・確認する (画面を撮る・クリック・キー入力・メニュー・ウインドウ)。

Claude が「アプリを実際に動かして確かめる」ときの道具。画面を書き換える操作をするが、
ファイルは画面写真 (shot) しか作らない。

  gui.py shot [名前] [--dir DIR] [--crop X,Y,W,H]   画面を撮り、ポイント座標の大きさに縮めた PNG のパスを出す
  gui.py click X Y [--double | --right]            その位置をクリック (座標は shot の画像と同じ)
  gui.py move X Y                                   マウスを動かすだけ (ツールチップを見る)
  gui.py drag X1 Y1 X2 Y2
  gui.py scroll X Y [--lines N]                     N>0 で下へ、N<0 で上へ
  gui.py key cmd+s | tab | pagedown | end | esc …   キー1つ (修飾キーは + でつなぐ)
  gui.py type TEXT [--keep-ime]                     文字を打つ (先に英数に切り替える。日本語は --paste)
  gui.py type TEXT --paste                          クリップボード経由で貼る (元の中身は戻す)
  gui.py activate APP                               アプリを前面に
  gui.py open FILE [--app APP]                      ファイルを開く
  gui.py menu APP "表示>ウインドウに合わせる"        メニュー項目を選ぶ (> で階層)
  gui.py menus APP [メニュー名]                       メニュー (の項目) の一覧
  gui.py window APP [--bounds X,Y,W,H]              前面ウインドウの位置と大きさを出す / 変える
  gui.py close APP [--save]                         アプリのウインドウを全部閉じる (既定は保存しない)
  gui.py check                                      アクセシビリティ・画面収録の権限と、画面がロック中かを確かめる

座標はすべて「メイン画面のポイント (左上が原点)」。shot は画面をポイントの幅に縮めて保存するので、
画像の上で読んだ座標をそのまま click に渡せる。--crop も同じ座標で指定する。

覚えておくこと:
- 権限はこのスクリプトを起動した端末アプリ (ターミナル・Ghostty など) に付く。
  クリック・キーが効かないときは `gui.py check`。
- AppleScript の `click at {x, y}` は効かない (-25208)。クリックは必ずこの click で。
- 日本語入力のまま type すると、かな変換されてしまう。type は既定で先に英数キー (key code 102) を送る。
- 拡大率の変更は、ショートカットより menu で選ぶほうが確実 (プレビューの cmd+9 などはアプリで意味が違う)。
- 画面がロック中 (外出中など) は、画面を撮っても真っ黒で、クリック・キーはロック画面に行く。
  check 以外のコマンドは、ロック中なら何もせず終了コード 3 で止まる (ロックを外すのは人の仕事。パスワードは打たない)。
- 保存も key cmd+s より menu "ファイル>保存" が確実 (プレビューで cmd+s が効かず保存されないことがあった)。保存できたかはファイルの更新時刻で確かめる。
"""

from __future__ import annotations

import sys

if not sys.flags.safe_path:
    del sys.path[0]

import argparse
import os
import subprocess
import tempfile
import time
from datetime import datetime
from pathlib import Path

import Quartz
from ApplicationServices import AXIsProcessTrusted

# --- 座標・画面 -------------------------------------------------------------


def main_display_points() -> tuple[int, int]:
    bounds = Quartz.CGDisplayBounds(Quartz.CGMainDisplayID())
    return int(bounds.size.width), int(bounds.size.height)


def default_shot_dir() -> Path:
    return Path(os.environ.get("GUI_SHOT_DIR", Path(tempfile.gettempdir()) / "gui-shots"))


def run(command: list[str], check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(command, check=check, text=True, capture_output=True)


def shot(name: str | None, directory: Path, crop: tuple[int, int, int, int] | None) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    stem = name or datetime.now().strftime("shot_%H%M%S")
    full = directory / f"{stem}_full.png"
    out = directory / f"{stem}.png"
    run(["screencapture", "-x", str(full)])
    width_points, _ = main_display_points()
    run(["sips", "--resampleWidth", str(width_points), str(full), "--out", str(out)])
    if crop:
        x, y, w, h = crop
        # sips -c は高さ・幅の順、--cropOffset は y・x の順
        run(["sips", "-c", str(h), str(w), "--cropOffset", str(y), str(x), str(out), "--out", str(out)])
    return out


# --- マウス -----------------------------------------------------------------


def post_mouse(kind: int, point: tuple[float, float], button: int, click_state: int = 1) -> None:
    event = Quartz.CGEventCreateMouseEvent(None, kind, point, button)
    Quartz.CGEventSetIntegerValueField(event, Quartz.kCGMouseEventClickState, click_state)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, event)


def move(x: float, y: float) -> None:
    post_mouse(Quartz.kCGEventMouseMoved, (x, y), Quartz.kCGMouseButtonLeft)
    time.sleep(0.15)


def click(x: float, y: float, count: int, right: bool) -> None:
    move(x, y)
    if right:
        down, up, button = Quartz.kCGEventRightMouseDown, Quartz.kCGEventRightMouseUp, Quartz.kCGMouseButtonRight
    else:
        down, up, button = Quartz.kCGEventLeftMouseDown, Quartz.kCGEventLeftMouseUp, Quartz.kCGMouseButtonLeft
    for state in range(1, count + 1):
        post_mouse(down, (x, y), button, state)
        time.sleep(0.06)
        post_mouse(up, (x, y), button, state)
        time.sleep(0.1)


def drag(x1: float, y1: float, x2: float, y2: float) -> None:
    move(x1, y1)
    post_mouse(Quartz.kCGEventLeftMouseDown, (x1, y1), Quartz.kCGMouseButtonLeft)
    steps = 20
    for i in range(1, steps + 1):
        point = (x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps)
        post_mouse(Quartz.kCGEventLeftMouseDragged, point, Quartz.kCGMouseButtonLeft)
        time.sleep(0.02)
    post_mouse(Quartz.kCGEventLeftMouseUp, (x2, y2), Quartz.kCGMouseButtonLeft)


def scroll(x: float, y: float, lines: int) -> None:
    move(x, y)
    event = Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitLine, 1, -lines)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, event)


# --- キーボード (System Events 経由。キー配列に左右されない) ----------------

KEY_CODES: dict[str, int] = {
    "return": 36, "enter": 76, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
    "forwarddelete": 117, "esc": 53, "escape": 53, "left": 123, "right": 124, "down": 125,
    "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "eisu": 102, "kana": 104,
    **{f"f{n}": code for n, code in zip(range(1, 13), [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111])},
}
MODIFIERS: dict[str, str] = {
    "cmd": "command down", "command": "command down", "shift": "shift down",
    "opt": "option down", "option": "option down", "alt": "option down",
    "ctrl": "control down", "control": "control down",
}


def applescript(*lines: str) -> str:
    args: list[str] = []
    for line in lines:
        args += ["-e", line]
    result = run(["osascript", *args], check=False)
    if result.returncode != 0:
        raise SystemExit(f"osascript: {result.stderr.strip()}")
    return result.stdout.strip()


def quote(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def key(combo: str) -> None:
    *mods, name = combo.lower().split("+")
    unknown = [m for m in mods if m not in MODIFIERS]
    if unknown:
        raise SystemExit(f"知らない修飾キー: {unknown} (使えるもの: {sorted(MODIFIERS)})")
    using = f" using {{{', '.join(MODIFIERS[m] for m in mods)}}}" if mods else ""
    if name in KEY_CODES:
        action = f"key code {KEY_CODES[name]}{using}"
    elif len(name) == 1:
        action = f"keystroke {quote(name)}{using}"
    else:
        raise SystemExit(f"知らないキー: {name} (名前のあるキー: {sorted(KEY_CODES)})")
    applescript(f'tell application "System Events" to {action}')


def type_text(text: str, keep_ime: bool, paste: bool) -> None:
    if paste:
        saved = run(["pbpaste"], check=False).stdout
        subprocess.run(["pbcopy"], input=text, text=True, check=True)
        key("cmd+v")
        time.sleep(0.3)
        subprocess.run(["pbcopy"], input=saved, text=True, check=True)
        return
    if not keep_ime:
        key("eisu")
        time.sleep(0.2)
    applescript(f'tell application "System Events" to keystroke {quote(text)}')


# --- アプリ・メニュー・ウインドウ -------------------------------------------


def menu_select(app: str, path: str) -> None:
    parts = [p.strip() for p in path.split(">")]
    if len(parts) < 2:
        raise SystemExit('メニューは "メニュー名>項目" の形で指定する')
    target = f"menu item {quote(parts[-1])}"
    for name in reversed(parts[1:-1]):
        target += f" of menu 1 of menu item {quote(name)}"
    target += f" of menu 1 of menu bar item {quote(parts[0])} of menu bar 1"
    applescript(
        f"tell application {quote(app)} to activate",
        "delay 0.3",
        f"tell application \"System Events\" to tell process {quote(app)} to click {target}",
    )


def menu_list(app: str, menu: str | None) -> str:
    if menu:
        script = f"get name of every menu item of menu 1 of menu bar item {quote(menu)} of menu bar 1"
    else:
        script = "get name of every menu bar item of menu bar 1"
    names = applescript(f"tell application \"System Events\" to tell process {quote(app)} to {script}")
    return "\n".join(n.strip() for n in names.split(",") if n.strip() != "missing value")


def window(app: str, bounds: tuple[int, int, int, int] | None) -> str:
    if bounds:
        x, y, w, h = bounds
        applescript(f"tell application {quote(app)} to set bounds of front window to {{{x}, {y}, {x + w}, {y + h}}}")
    left, top, right, bottom = (int(v) for v in applescript(
        f"tell application {quote(app)} to get bounds of front window").split(", "))
    return f"{left},{top},{right - left},{bottom - top}"


def close_all(app: str, save: bool) -> None:
    saving = "yes" if save else "no"
    # Adobe Acrobat Reader などは window の close を受け付けず、document なら受け付ける
    for target in ("every window", "every document"):
        result = run(["osascript", "-e", f"tell application {quote(app)} to close {target} saving {saving}"], check=False)
        if result.returncode == 0:
            return
    raise SystemExit(f"{app} のウインドウを閉じられなかった: {result.stderr.strip()}")


def screen_locked() -> bool:
    """画面がロック中か (ロック画面・スクリーンセーバーのあとのロックを含む)。"""
    session = Quartz.CGSessionCopyCurrentDictionary()
    return bool(session and session.get("CGSSessionScreenIsLocked", False))


LOCKED_EXIT_CODE: int = 3


def check() -> int:
    ok = True
    if screen_locked():
        ok = False
        print("画面: ロック中 → 画面は撮れず (真っ黒)、クリック・キーも効かない。人がロックを外すまで待つ")
    else:
        print("画面: ロックされていない")
    if AXIsProcessTrusted():
        print("アクセシビリティ: OK (クリック・キー入力ができる)")
    else:
        ok = False
        print("アクセシビリティ: なし → システム設定 > プライバシーとセキュリティ > アクセシビリティ で、この端末アプリを許可する")
    if Quartz.CGPreflightScreenCaptureAccess():
        print("画面収録: OK")
    else:
        ok = False
        print("画面収録: なし → システム設定 > プライバシーとセキュリティ > 画面収録 で、この端末アプリを許可する")
    width, height = main_display_points()
    print(f"メイン画面: {width}x{height} ポイント")
    return 0 if ok else 1


# --- 引数 -------------------------------------------------------------------


def four_ints(text: str) -> tuple[int, int, int, int]:
    values = [int(v) for v in text.split(",")]
    if len(values) != 4:
        raise argparse.ArgumentTypeError("X,Y,W,H の4つをカンマ区切りで")
    return values[0], values[1], values[2], values[3]


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("shot", help="画面を撮る")
    p.add_argument("name", nargs="?")
    p.add_argument("--dir", type=Path, default=default_shot_dir(), help="保存先 (既定 $GUI_SHOT_DIR か $TMPDIR/gui-shots)")
    p.add_argument("--crop", type=four_ints, help="X,Y,W,H (ポイント)")

    p = sub.add_parser("click", help="クリック")
    p.add_argument("x", type=float)
    p.add_argument("y", type=float)
    g = p.add_mutually_exclusive_group()
    g.add_argument("--double", action="store_true")
    g.add_argument("--right", action="store_true")

    p = sub.add_parser("move", help="マウスを動かす")
    p.add_argument("x", type=float)
    p.add_argument("y", type=float)

    p = sub.add_parser("drag", help="ドラッグ")
    for name in ("x1", "y1", "x2", "y2"):
        p.add_argument(name, type=float)

    p = sub.add_parser("scroll", help="スクロール")
    p.add_argument("x", type=float)
    p.add_argument("y", type=float)
    p.add_argument("--lines", type=int, default=5)

    p = sub.add_parser("key", help="キー1つ (例: cmd+s, tab, pagedown)")
    p.add_argument("combo")

    p = sub.add_parser("type", help="文字を打つ")
    p.add_argument("text")
    p.add_argument("--keep-ime", action="store_true", help="英数に切り替えない")
    p.add_argument("--paste", action="store_true", help="クリップボード経由で貼る (日本語など)")

    p = sub.add_parser("activate", help="アプリを前面に")
    p.add_argument("app")

    p = sub.add_parser("open", help="ファイルを開く")
    p.add_argument("file", type=Path)
    p.add_argument("--app")

    p = sub.add_parser("menu", help='メニュー項目を選ぶ ("表示>ウインドウに合わせる")')
    p.add_argument("app")
    p.add_argument("path")

    p = sub.add_parser("menus", help="メニューの一覧")
    p.add_argument("app")
    p.add_argument("menu", nargs="?")

    p = sub.add_parser("window", help="前面ウインドウの位置・大きさ")
    p.add_argument("app")
    p.add_argument("--bounds", type=four_ints, help="X,Y,W,H に変える")

    p = sub.add_parser("close", help="ウインドウを全部閉じる")
    p.add_argument("app")
    p.add_argument("--save", action="store_true")

    sub.add_parser("check", help="権限を確かめる")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    if args.command != "check" and screen_locked():
        print("画面がロック中なので何もしない (撮っても真っ黒・クリックはロック画面に行く)。人にロックを外してもらう", file=sys.stderr)
        return LOCKED_EXIT_CODE
    match args.command:
        case "shot":
            print(shot(args.name, args.dir, args.crop))
        case "click":
            click(args.x, args.y, 2 if args.double else 1, args.right)
        case "move":
            move(args.x, args.y)
        case "drag":
            drag(args.x1, args.y1, args.x2, args.y2)
        case "scroll":
            scroll(args.x, args.y, args.lines)
        case "key":
            key(args.combo)
        case "type":
            type_text(args.text, args.keep_ime, args.paste)
        case "activate":
            applescript(f"tell application {quote(args.app)} to activate")
        case "open":
            run(["open", *(["-a", args.app] if args.app else []), str(args.file)])
        case "menu":
            menu_select(args.app, args.path)
        case "menus":
            print(menu_list(args.app, args.menu))
        case "window":
            print(window(args.app, args.bounds))
        case "close":
            close_all(args.app, args.save)
        case "check":
            return check()
    return 0


if __name__ == "__main__":
    sys.exit(main())
