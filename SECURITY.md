# Security

**Please report problems privately**, through "Report a vulnerability" on this repository's Security tab, not as an issue. Only the newest release gets fixes. Problems in
T3 Code, Blood, Hex, Chrome or Tailscale go to their makers.

**What is at stake.** A login that may send can make agents run commands on the computer that T3 runs on.

**These count as security problems:**
- a message, answer or stop that reaches another thread than the one shown, or reaches it twice
- anything sent, approved or stopped by looking alone, or by a page
- a login, pairing link or words of a thread in a log or a crash report
- text, a picture or a page from an agent that runs code outside its sandbox, reads files, or reaches the headset, the home network or a tailnet
- gaze or sound that leaves the headset or is kept without being asked for

**Known limits, not bugs.** Everything on the headset runs as one user, so another program there can read the logins (files with mode 600). A pairing over plain `http` can
be read by others on that network; the app says so. A page may load things from the public internet, and so tell a stranger that it was opened. Blood is
young; the app uses none of its network encryption: connections to T3 are made by Node.

Never attach a gaze recording, a login, a pairing link or a real thread to a report.
