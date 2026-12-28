# Pages on the headset

What an agent publishes as HTML opens in the app. This is how, what holds a page in, and why it was built this way. The C side is `shim/web.c`
and `tools/web.sh`, the app's side `app/src/ui/viewer.blood` and `app/src/app/pages.blood`. MCP apps and other themes than T3's dark one are not done.

## The choice
Run `chrome-headless-shell` (linux-arm64) as a child of the app, driven over a private CDP pipe, one browser for all pages.
It is the same browser, version and SHA-256 that T3's own server pins for `html_preview`. Download it into the app's data
directory the first time someone opens a page. Without it, show the title card.
Let the app, not Chrome, decide when each frame is drawn (`HeadlessExperimental.beginFrame`): it roughly halves the CPU of an animated page.

## As built
The interface is in `shim/tx.h` (C) and `app/src/web/web.blood`. Tests: `tests/web/run.sh`, `load.sh` (timing, life) and `attack.sh` (hostile pages).

| Measure, 1200x900 at 1.5x, simulator | Result |
|---|---|
| New browser to first picture | 0.7 s median of 24, worst 2 s |
| First page of a run | about 0.75 s more, unless the app asked for `browser()` a second before: the files are checked |
| Next page | under 0.1 s |
| Input to image, median: hover / press / scroll | 61 / 64 / 85 ms |
| Images per second: animated / pointing | 10 / 15, no missed simulator frame |
| Browser CPU: animated / still / hidden | 25 / 2.5 / 0 % of one core |

- **One page at a time.** Chrome 159 stalls a second tab under `beginFrame`. One tab is emptied and used again; `window.name` is cleared
  and the history reset.
- **One scope per browser** (`systemd-run --user --scope`, no rights needed, about 30 ms): 1.5 GB, no swap, 512 threads, frozen while hidden,
  killed as a whole. Its name carries the app's pid and start time, so the next start ends what a killed app left. Without a systemd
  user session the browser does not start.
- **CPU.** `CPUQuota` does nothing here: SteamOS runs a `sched_ext` scheduler that ignores it. The browser is held to two middle cores instead, and
  20 s in a row above one whole core is a fault. A busy page can therefore cost up to two cores for 20 s, three times, before it is given up.
- **Faults** reload the page; the third within a minute gives up. Faults: crash, memory, CPU, 12 s without an answer or a picture, and leaving its own document.
- **Scrolls** go one at a time. Two unanswered wheel events can stop `beginFrame` for ever on a page that fits its panel.
- **Tall pages.** Once a page rests, it is laid out as high as it is, up to three panels (2772 px), and so is its picture. The app scrolls by moving
  the panel's window over it (`tx_panel_window`), at the display's rate and with a soft start and end. For a longer page Chrome is asked for the
  next stretch before the window gets there. A list under the pointer still gets the wheel until it is at its end; links into the page move the window.
  The first tall picture must show what was on show, else the page stays as high as the panel and scrolls by the wheel as before: `100vh` layouts,
  bars at the bottom. So does a page that changes by itself more than about twice a second. Lost on tall pages: what a page does while it is
  scrolled (sticky headers, scroll events), except where the picture is changed.
- **The document is served once per load**, so a page cannot reload itself.
- **A link** needs the release of a press that began inside the page. Navigations by script are ignored, addresses with `user@` refused. `window.open`
  and a scripted click on a link within a second of a real press still give one: show `host_of(url)` apart and ask for a separate press.
- **Another program of the same user** cannot open the control channel (sockets, and `ptrace_scope` is 1), but it could always replace the app.
  The unpacked files are compared with a pinned hash after unpacking and once per run; a changed browser is removed and offered again.

### In the app
- **The card** stands in the timeline where the agent published the page: title and state (loading, press to open, why it failed). T3 has no notion of
  versions: every `html_render` is a new attachment and a new entry, and each is shown as its own card. Pictures stand there themselves.
- **A press** opens it in the reader's place. Title, thread and Close are drawn on the centre panel, the page on its own panel below them. BACK and
  Close end it, and opening another thread does. The panel is 1020x924 at 1.4x, so the page is 728 wide, the width T3 measures for.
- **Pointing.** Eyes, or a hand that moved in the last 2.5 s: one in the lap often aims at something too. Pointer, press and stick go to the page only
  while it is what is pointed at. Only a hand can drag; a press with the eyes ends where it began.
- **The browser** is offered by the first page that is opened, with its size, progress and a way to stop.
- **A link** in an agent's page shows its host apart from the whole address and needs a press of its own. It opens as a site (`tx_web_site`): the same
  sandbox and proxy with an empty browser, but it may navigate by itself. Its host is in the app's title line. BACK follows its history, then returns to the page.
- **Typing** goes to the focused field through `Input.insertText`, only after a dictation that began while that field had the focus, and never into a
  password field. **Zoom** is the browser's page scale, so small print stays sharp. **Add to message** writes a picture of the panel to a file.
- **Files.** The core fetches them with `orchestration:read`, up to 26 MiB for a page (T3 allows 25) and 32 MB for a picture. A picture that an agent looked at by path
  or shows in a message needs T3's `filesystem:read`. A link may leave that out; then its card says so.
- **Pictures** are decoded by the system's own `glycin-thumbnailer` in a bubblewrap that holds one file and no network (`shim/image.c`): at most 24 at
  a time, scaled down on the way, 10 s of CPU, 2 GB of address space.
- **Layers.** The page took the panel of the trial's ring. While one is on show and a spoken text asks which of two cards it is for, the line above the
  reader makes room: 14 are all there are.

### The way to the internet
    page -> Chrome, empty network namespace -> 127.0.0.1:1080 in that namespace -> core/src/proxy.ts, a process of its own -> public address
- web.c makes that one listening socket inside the browser's namespace and gives it to the proxy as descriptor 3. Nothing listens on the headset itself.
- The proxy speaks SOCKS5, looks names up itself, refuses the name if **any** of its addresses is not public, and connects to the address it checked, so a
  name cannot change its mind in between. Ports 80 and 443 only. Limits: number of connections, time to connect, idle time, bytes, total time.
  Names are looked up by a resolver for each request (c-ares, no system threads), which stops when the browser gives up. Local names (`.local`, `.lan`,
  `.ts.net`, one word, ...) are refused without a lookup, because the answer would tell a page what is there. The app writes `n` to the proxy's standard input
  when a page opens and no other is: that ends every connection and gives the new page the whole byte allowance.
  Not covered: the home's own public IPv4 address. The headset does not know it, so what a router offers there to the outside is within a page's reach.
  The list of what is not public follows T3's `publicProxy.ts`, with IPv4 inside IPv6 taken out and judged by itself.
- It is a process of its own (`node --permission`, 48 MB heap) and not part of the core: a page can keep it busy or make it fall over, and the core holds
  the logins and must not stall. When it is gone, connections are refused and pages have no network.
- A redirect or a WebSocket is just another connection, checked like the first. QUIC, WebRTC and DNS have nothing to go through; they are also off.
- The page is served as `http://preview.localhost/<n>`: a secure context for scripts, as in T3's preview, that may also load plain `http` files.
- Cookies are cleared between pages. Storage of frames from other sites lasts until the browser stops, a minute after the last page.
- A file that never comes: after 6 s without anything on show the proxy cuts what is open, and the page shows without it.

## How T3 does it (read, not run; paths are in the T3 repo)
- `html_render` stores the page as an attachment whose id ends in `-html`, up to 25 MiB, local images inlined as data URIs
  (`apps/server/src/htmlRender/HtmlRender.ts:48,718-737`). `html_preview` only returns a PNG to the agent.
- The timeline carries `{attachmentId, title, height, heights?}` in the tool item's output
  (`packages/shared/src/htmlRender.ts:41`, `packages/shared/src/toolOutput.ts:294`).
- A client calls `assets.createUrl` with `{_tag:"attachment", attachmentId, fileName, mimeType:"text/html", disposition:"inline"}`
  (`apps/web/src/components/chat/HtmlRenderFrame.tsx:79-85`), then does a plain GET of `/api/assets/<token>/<name>`.
  Scope: `orchestration:read` (`apps/server/src/auth/RpcAuthorization.ts:351-361`). Workspace and media files need the filesystem read scope.
  The signed URL is itself the grant and lasts one hour or a little more (`apps/server/src/assets/AssetAccess.ts:76-78,975-979`).
- Theme: CSS variables, sent as JSON in the URL fragment `#t3-theme=...`; a script T3 put in the page at publish time applies it
  before first paint. Later changes go by `postMessage` (`packages/shared/src/htmlRender.ts:485-501`, `htmlRender/bootstrap.js`).
- Sandbox: the response carries `sandbox allow-scripts allow-forms allow-popups allow-downloads` (`apps/server/src/http.ts:98-99`),
  so the page has an opaque origin. That policy does **not** limit the network: remote URLs load as they are.
- The closest model for us is the phone app: it loads the page at the top level and injects messages
  (`apps/mobile/src/features/threads/HtmlRenderWebView.tsx`). At the top level the page does not report its own height; we ask for it.
- `ChatCanvas.tsx` is only the layout around the chat column. It holds no HTML and needs no port.
- MCP apps are the same attachments with `renderIntent:"mcp-app"` plus a host protocol. Showing one and reading its resources needs
  read scope; calling tools or updating model context needs `orchestration:operate` (`RpcAuthorization.ts:228-231`).
  They need a bridge that answers `ui/initialize`, so they come second.

## Ways to render, compared
| Way | What an installer needs | Verdict |
|---|---|---|
| `chrome-headless-shell` linux-arm64 | Nothing by hand: 130 MB download, 282 MB on disk | Use |
| Chrome Flatpak | Must have installed it; it is their real browser | No: separate profile possible, but wrong trust and version |
| Steam's own CEF | Nothing | No: private, changes with Steam, and driving it touches Steam |
| WPE / WebKitGTK | Unknown; not checked on the device | Not needed: the shell runs |
| Playwright arm64 build | A Node or Python tool as well | Same browser, more parts |
| Picture from the T3 server | A server change: clients cannot call `html_preview` | Needs a change in T3; still only |
| Rendering on another machine | A second machine and a service on it | No: breaks plug and play |

On this headset every library the arm64 binary needs was already present (`ldd` clean), as were bubblewrap and libjpeg-turbo.
An installer therefore does nothing by hand. Another SteamOS version could differ, so run the same check at first use.

## Security rules
Each marked with what was tested, on the headset in the simulator.
1. The app fetches the page and gives the browser bytes. The browser never gets a T3 URL, token or cookie. *(bytes: tested)*
2. The public internet and nothing else: see "The way to the internet". *(Tested: public names over http, https and wss are reached; loopback, LAN, link-local,
   Tailscale, cloud metadata, mapped and decimal forms, other ports and `file:` are not; with the proxy killed nothing is. Redirects and names with
   private or mixed answers are tested on the proxy itself, `core/test/proxy.test.ts`)*
3. The CSP is only `sandbox allow-scripts allow-forms`: what T3's viewer sends, without `allow-popups` and `allow-downloads`. Never `allow-same-origin`.
   *(Origin null, storage blocked: tested)*
4. Chrome's own sandbox stays on. Never `--no-sandbox`; if it will not start, show the still card. *(Tested inside bubblewrap: page
   processes run under seccomp, two PID namespaces further in)*
5. bubblewrap shows it only `/usr`, fonts, its own files and an empty `/tmp`: no home, Steam files, Chrome profile or session bus.
   *(Tested: `/home`, `/run` and `/var` do not exist inside, and the only network device is a loopback on which only our proxy listens)*
6. CDP over inherited sockets, never a port and not pipes, which other processes can open through `/proc`. A new throwaway profile each start, deleted at exit. *(Tested)*
7. Downloads, popups, camera, microphone and location denied. A page that leaves for a `blob:` document, where Permissions-Policy is lost, is ended. A link shows its full address and needs a separate press.
8. A page never reaches T3 commands. Its events are untrusted text. Gaze alone sends nothing but hover, and only while pointing at the page.
   T3 chrome (title, thread, close) is drawn outside the page so a page cannot imitate it.
9. Pin version, SHA-256 and the hash of the unpacked files (`TREE` in `tools/web.sh`), and move with T3's pin: an old browser running agent-written pages is a real risk.
10. Pages reach the internet without a question (a decision). A page can therefore tell a stranger that it was opened, and what is written in it.
    It knows nothing else: no login, no file, no other page.

## claude.ai artifacts
They are not T3 attachments: a T3 thread only contains a link. Most need a claude.ai login, which this browser must never hold, so the app
shows the link. When the agent also has the HTML it can call `html_render`, and that copy works fully here.
