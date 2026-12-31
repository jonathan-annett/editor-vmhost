// The box's side of vmhost: the command, as a shell script to be put in the
// box. It needs only a POSIX shell, base64, realpath, and a way to connect
// to the host's channel, which is given: for unkernel, "kwbox vsock connect".
// No imports of the editor's.

import { VMHOST_PORT, VMHOST_VERSION } from "./protocol.js";

/** Where the command is put in the box. */
export const VMHOST_PATH = "/usr/local/bin/vmhost";

/**
 * The script. `connect` is the command that connects standard input and
 * output to port `port` of the box's host.
 */
export function vmhostScript(connect: string, port = VMHOST_PORT): string {
  return `#!/bin/sh
# vmhost: ask the page that hosts this machine (the editor) for something.
# Put here by the editor. It sends one request over the machine's own
# channel to its host: no network is involved.

usage() {
  cat <<'USAGE'
vmhost: ask the editor that hosts this machine for something

  vmhost open FILE              open a file of the folder in the editor
  vmhost toast TEXT             show a short message to the user
  vmhost preview [--tab] PORT [PATH]
                                show a server of this machine in the editor's preview,
                                or with --tab in a browser tab of its own
  vmhost look [--html]          what the preview shows now, as text: the page's address,
                                title, console messages and visible text (--html: its
                                markup too). The preview must be open in the panel.
  vmhost look --html-only       the page's markup as it is now, and nothing else
  vmhost look --image FILE      a picture of the preview as it is now, written to FILE
                                (a PNG). The user has to allow it first, with "Let Linux
                                see" in the Linux panel; it shows the preview only.
  vmhost status                 what is open in the editor
  vmhost ask [--other] [--timeout SECONDS [--default CHOICE]] QUESTION [CHOICE...]
                                put a question to the user, wait, and print the answer:
                                the choice they picked, or with --other what they typed.
                                It waits as long as it takes, unless --timeout is given;
                                then --default, if given, is printed as the answer.

It exits 0 if the editor did it, 1 with the reason if it did not, and 2 if a
question got no answer (dismissed, or timed out with no default).

  vmhost ask "Milk in your coffee?" yes no
  vmhost ask --other "Milk in your coffee?" yes no
  vmhost ask --timeout 60 --default no "Overwrite the build folder?" yes no
USAGE
}

case "\${1:-}" in
  ""|-h|--help|help) usage; exit 0 ;;
esac

action=$1
shift
case "$action" in
  # The editor wants the whole path: it does not know this shell's directory.
  open) [ $# -ge 1 ] && { first=$(realpath -m -- "$1") || exit 1; shift; set -- "$first" "$@"; } ;;
  # The words of a message may be given apart.
  toast) [ $# -gt 1 ] && set -- "$*" ;;
  # A picture is written here, to the file named: the editor knows nothing of this machine's files.
  look)
    if [ "\${1:-}" = "--image" ]; then
      [ $# -eq 2 ] && [ -n "$2" ] || { echo "vmhost: usage: vmhost look --image FILE" >&2; exit 1; }
      image=$2
      set -- --image
    elif [ "\${1:-}" = "--html-only" ]; then
      [ $# -eq 1 ] || { echo "vmhost: usage: vmhost look --html-only" >&2; exit 1; }
      only=html
      set -- --html
    fi ;;
esac

answer=$(
  {
    printf '%s %s\\n' '${VMHOST_VERSION}' "$action"
    for arg in "$@"; do
      printf '%s' "$arg" | base64 -w0
      printf '\\n'
    done
    printf '.\\n'
  } | ${connect} ${port} 2>/dev/null
)
first=$(printf '%s\\n' "$answer" | head -n 1)
case "$first" in
  ok)
    if [ -n "\${image:-}" ]; then
      about=$(printf '%s\\n' "$answer" | sed -n 2p)
      case "$about" in
        image:\\ png\\ *) ;;
        *) echo "vmhost: the editor sent no picture" >&2; exit 1 ;;
      esac
      printf '%s\\n' "$answer" | tail -n +3 | base64 -d > "$image" || { echo "vmhost: the picture could not be written to $image" >&2; exit 1; }
      echo "saved $image (\${about#image: })"
      exit 0
    fi
    if [ -n "\${only:-}" ]; then
      # The editor's answer is the same as for --html: only the part after its heading is printed.
      printf '%s\\n' "$answer" | tail -n +2 | sed '1,/^--- html$/d' | sed '/^$/d'
      exit 0
    fi
    printf '%s\\n' "$answer" | tail -n +2 | sed '/^$/d'
    exit 0
    ;;
  none\\ *)
    echo "vmhost: \${first#none }" >&2
    exit 2
    ;;
  error\\ *)
    echo "vmhost: \${first#error }" >&2
    exit 1
    ;;
  *)
    echo "vmhost: the editor did not answer (is its Linux panel still open?)" >&2
    exit 1
    ;;
esac
`;
}
