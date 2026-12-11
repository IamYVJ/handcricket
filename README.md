# Hand Cricket

A quiet, typographic take on the schoolyard finger game, for two to eight players, peer to peer. Built with plain HTML, CSS and JavaScript. No build step, no dependencies.

[Play Now](https://iamyvj.github.io/handcricket)

## How to play

- Every ball, the batter and the bowler secretly pick a number at the same time.
- Different numbers: the batter scores. Same number: OUT.
- **Teams**: two sides, from a 1 v 1 duel up to 4 v 4. A toss (odd or even, then a number each from the captains) decides who bats first. The second side chases the target. Win by wickets in hand or by runs; a tie goes to a super over.
- **Ladder**: free-for-all. Everyone bats once while the others take turns bowling. Most runs wins, with fewer balls as the tiebreak.
- Play with friends over a room code, or against bots on your own.

## Rules and variations

The host sets these in the lobby. Presets set several at once, and every toggle stays editable.

| Rule | Options | Default |
|---|---|---|
| Format | Teams, Ladder | Teams |
| Numbers | 1-6, 0-6, 1-10 | 1-6 |
| Overs per innings | Unlimited, 1, 2, 3, 5, 10 | Unlimited |
| Lives (wickets per batter) | 1, 2, 3 | 1 |
| Runs count | Batter's number, or bowler's number (Reverse) | Batter |
| Zero defend (0-6 only) | Batter shows 0: scores the bowler's number; both 0 is out | Off |
| No-ball and free hit | Bowler repeats their own last number: no-ball, +1 run, cannot be out; next ball is a free hit | Off |
| Repeat cap | Batter may not show one number more than 2 or 3 balls in a row | Off |
| Toss | Hand (odd or even) or coin; teams only | Hand |
| Super over | A tie is decided over one over, up to three times; teams only | On |
| Pick timer | Off, 5, 10, 15 seconds; a random legal number is picked on expiry | 10 |
| Bot level | Easy, Sharp | Sharp |
| Shuffle pad | The number buttons change places every ball, for every player; keyboard digits still type their own number | Off |

Presets: **Classic** (the defaults), **Gully** (0-6, zero defend, no-ball, repeat cap 3, 2 overs, 2 lives), **Blitz** (1-10, 1 over, 5 second timer), **Reverse** (bowler's number scores, 2 overs).

## Controls

| Action | Keyboard | Touch |
|---|---|---|
| Pick a number | Number keys (0 is 10 on 1-10) | Number pad |
| Toss call | O / E | Odd / Even |
| Bat or bowl | B / W | Bat / Bowl |
| Scorecard | S | Scorecard |
| Close overlay | Esc | Close |
| Mute | M | Sound |

## Features

- Two to eight seats, humans and bots mixed, with teams or a free-for-all ladder
- Four presets and a dozen host toggles
- Join by four-letter code or shared link
- TV mode: put the live scoreboard on a TV or second screen, with no seat and no name
- Scorecards for every innings, over strip, chase line and live standings
- Light, dark or automatic theme; synthesised sound; installable and works offline for bot games

## TV mode

Any screen can watch a room without taking a seat. Type the code on the home screen and press **Watch**, or open the room's **TV link** (`?watch=CODE`, copied from the lobby), which goes straight to the scoreboard. The TV shows the room code large in the lobby so others can join from it, then a big-screen scoreboard: the score, the chase, the over and each reveal, and who the table is waiting on. It never shows a pending pick, because the host sends watchers only the public table.

A room takes up to eight watchers, and the lobby shows how many screens are watching. A watching tab never touches the saved session, so a second window on the host's own laptop is safe. It asks the browser to keep the screen awake, and it keeps reconnecting if the host drops out. Browsers only play sound after a tap, so tap the TV once if you want sound.

## Multiplayer notes

Rooms are peer to peer over WebRTC, using the public PeerJS broker only to introduce players. The host's browser is the authority: it holds the game, checks every move and sends each player only what they may see. A pick stays hidden from other players until both are in, but the host's own device holds it, so the host could in principle read a pending pick. A random clientId kept in each player's browser is the ticket to their seat, so rejoining after a dropped connection returns you to it; anyone who learns it could take that seat, which is acceptable for a game among friends.

## Tech

Plain HTML, CSS and JavaScript ES modules, no build step. The rules engine is pure and tested headlessly with `npm test`, including a simulated network, privacy checks and thousands of bot-only games. Visitor counts by GoatCounter: a cookieless page-view count, with no game data.

## License

MIT. All art and code are original.
