# The Best is History

A zero-backend, Jackbox-style multiplayer bluffing-trivia party game built with vanilla **HTML, CSS, and JavaScript** for static hosting on **GitHub Pages**.

## How It Works

- **TV / Host Screen (`index.html`):** Creates a random 4-letter room code using **PeerJS** (`bestishistory-XXXX`), shows a scannable QR code via `qrcodejs`, loads themed story packs dynamically from `packs/manifest.json`, runs the authoritative game loop, and plays optional synthesised Web Audio API sound effects.
- **Player Controller (`play.html`):** Mobile-first phone screen with `?code=` auto-fill, persistent `playerId` stored in `localStorage`, automatic reconnection after phone sleep/lock, exact-match rejection prompts, and self-vote prevention.
- **Remote Host (First Player):** The first player to join a room automatically receives **Remote Host** controls on their phone (story packs, rounds, **Start Game**, **End Timer**, **Skip Reveal**, **Next Round**, **Play Again**, **Reset Room**, and **TV Sound** toggle). If they leave during the lobby, host control hands off automatically to the next player.
- **Uppercase Tabloid Equality:** Headlines, official answers, and player submissions are stored in normal case in JSON and runtime state, then uppercased strictly via CSS so bluffs and the real answer always look identical.

## File Structure

- `index.html` — Host / TV screen (16:9 living-room layout)
- `play.html` — Player / phone controller
- `styles.css` — Shared modern tabloid design system
- `host.js` — Authoritative PeerJS host server, timers, scoring, audio cues, and `localStorage` recovery
- `play.js` — Mobile PeerJS client with heartbeat auto-reconnect
- `packs/manifest.json` — Dynamic pack registry loaded by the host lobby
- `packs/*.json` — 10 themed packs containing 50 facts each (500 total)

## Playing Locally or on GitHub Pages

Because packs are fetched dynamically via `fetch()`, serve the folder over HTTP rather than opening `index.html` directly over `file://`:

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000/index.html` on the TV/laptop and scan the QR code (or open `play.html?code=ABCD`) on 2+ phones.

To publish on **GitHub Pages**, push this repository and enable **Settings → Pages → Deploy from a branch (`main`, `/ (root)`)**. No build step is required.

## Fullscreen & Connection Troubleshooting

- **Fullscreen:** Click **Fullscreen** in the TV masthead or the expand icon in the phone header. On iPhone Safari (which restricts the web Fullscreen API), tap **Share → Add to Home Screen** for a full-screen layout.
- **Phones Stuck Connecting:** Both host and player pages use **PeerJS** with multiple STUN servers plus EU/US TURN relays (UDP & TCP). If a phone on the same Wi-Fi still cannot connect, pause **VPN by Google** or any active VPN/Private DNS and tap **Join Game** again.

## Configuration

- **Scoring Multiplier:** Adjust `CONFIG.SCORE_MULTIPLIER` at the top of `host.js` (default `100` awards `+100` per player fooled and `+200` for spotting the truth; set to `1` for simple `1 / 2` scoring).
- **Adding New Packs:** Add a JSON file matching the `{ packId, title, items }` schema inside `packs/` and register it in `packs/manifest.json` — it appears automatically in the host lobby.

## Included Story Packs (50 Facts Each)

1. `christmas_1.json` — Christmas 1
2. `ancient_world_1.json` — Ancient World 1
3. `nature_1.json` — Nature 1
4. `technology_1.json` — Technology 1
5. `sports_1.json` — Sports 1
6. `literature_1.json` — Literature 1
7. `tv_and_film_1.json` — TV and Film 1
8. `food_and_drink_1.json` — Food and Drink 1
9. `kings_and_queens_1.json` — Kings and Queens 1
10. `science_1.json` — Science 1