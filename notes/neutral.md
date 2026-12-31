# This machine

You are in a Linux machine that runs inside a web page: a code editor in someone's
browser. It is a real Linux kernel compiled to WebAssembly, with Debian on it.

- The folder the user has open in the editor is mounted here, usually at `/work`. Files
  you change there change in the editor, and the other way round.
- The machine has one CPU and limited memory. It is slower than a computer.
- There is no init system: nothing starts at boot except `~/.vmhost/startup`, if that file
  exists and is executable. It is run once after each boot, as you, in the folder, and
  what it prints goes to `~/.vmhost/startup.log`.
- `halt`, `poweroff`, `shutdown` and `reboot` turn the whole machine off, and you with it.
- The network may be limited to Debian's packages. Ask the user before assuming more.

## vmhost

`vmhost` asks the editor for something. Run `vmhost --help` for what this editor's can do.
It exits 0 if the editor did it, 1 with the reason if it did not, and 2 if a question got
no answer.
