# The Best is History

A zero-backend, Jackbox-style multiplayer bluffing-trivia party game built with vanilla **HTML, CSS, and JavaScript** for static hosting on **GitHub Pages**.

## How It Works

- **Home Screen (`index.html`):** Choose **Start a Game** (opens the TV/host lobby with room code & QR code) or **Join a Game** (opens the mobile player controller).
- **TV / Host Screen (`index.html`):** Creates a random 4-letter room code using **PeerJS** (`bestishistory-XXXX`), shows a scannable QR code via `qrcodejs`, lets the host remove accidental or departed players in the lobby, loads themed story packs dynamically from `packs/manifest.json`, runs the authoritative game loop (90-second bluffing timer with automatic +30s bonus when an answer is too close to another), and plays optional synthesised Web Audio API sound effects.
- **Player Controller (`play.html`):** Mobile-first phone screen with `?code=` auto-fill, 16 selectable vector animal avatars, editable nickname and avatar in the lobby (including after **Play Again**), persistent `playerId` stored in `localStorage`, automatic reconnection after phone sleep/lock, neutral similarity warnings (checking plurals, articles, UK/US spelling, number words converted to digits, and minor typos without giving away whether it matched the truth or another player), and self-vote prevention.
- **Remote Host (First Player):** The first player to join a room automatically receives **Remote Host** controls on their phone (story packs, rounds, removing lobby players, **Start Game**, **End Timer**, **Skip Reveal**, **Next Round**, **Play Again**, **Reset Room**, and **TV Sound** toggle). If they leave during the lobby, host control hands off automatically to the next player.
- **Play Again & Re-joining:** At the end of a game, **Play Again** returns everyone to the lobby with scores reset while keeping the QR code live so new players can join (or latecomers can wait in Game Over and jump straight into the next lobby).
- **Uppercase Tabloid Equality:** Headlines, official answers, and player submissions are stored in normal case in JSON and runtime state, then uppercased strictly via CSS so bluffs and the real answer always look identical. Written number words (including common typos like `tweleve`) are automatically normalised into digits (e.g. `12`) for both real and submitted answers.

## File Structure

- `index.html` — Home mode chooser & Host / TV screen (16:9 living-room layout)
- `play.html` — Player / phone controller
- `styles.css` — Shared modern tabloid design system
- `avatars.js` & `avatars/*.svg` — 16 cartoon animal-head vector avatars and safe DOM helpers
- `host.js` — Authoritative PeerJS host server, timers, number normalisation, fuzzy duplicate check, scoring, audio cues, and `localStorage` recovery
- `play.js` — Mobile PeerJS client with avatar picker and heartbeat auto-reconnect
- `packs/manifest.json` — Dynamic pack registry loaded by the host lobby
- `packs/*.json` — 15 themed packs containing 50 facts each (750 total)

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
11. `disney_1.json` — Disney
12. `ancient_world_2.json` — Ancient World 2
13. `technology_2.json` — Technology 2
14. `musicals_1.json` — Musicals
15. `war_and_peace_1.json` — War and Peace