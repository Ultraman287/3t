# Contributing

Bug reports, ideas and pull requests are welcome. Please open an issue before you build a feature; small fixes need none.
[docs/DEVELOPING.md](docs/DEVELOPING.md) tells how to build and test. Most work needs no headset.

- The checks do not start by themselves for a pull request. A maintainer reads it first and then starts them. Run `tools/dev test` on your side before.
- One problem per pull request, with a title like `fix(ui): the list keeps its place`.
- Say what you ran. For anything you can see, add pictures from the simulator, before and after. Changes to `shim/xr.c`, comfort or aiming need a run on a headset: say which one.
- A fix comes with a test. A change of aiming comes with the score before and after (`tools/score.sh`).
- `shim/tx.h`, `docs/PROTOCOL.md` and `app/src/model/types.blood` are contracts: change both sides, the fixture and the document together.
- [SPEC.md](SPEC.md) has the rules that must stay true. Above all: nothing is ever sent by looking, or to another thread than the one shown.
- If AI wrote code, name the model, and read every line before you send it.
- Never add a gaze recording, a recording of a voice, a real thread, a login or a private address. `tools/public_check.sh` looks for these.
- Problems with this app belong here, not with T3 Tools. Report them to T3 only if they also happen in T3's own app.

Good places to start: how a kind of item is drawn (`app/src/ui/items.blood`), other headsets with eye tracking (`tools/gaze_probe.c`, `shim/xr.c`), other languages for dictation.

What you contribute is under the [MIT licence](LICENSE).
