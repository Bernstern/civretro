# civretro

CivRetro is a combination of mods and tools for recording and replaying Civ 7 games for post-hoc analysis. It is currently work in progress.

## How it works

Civilization 7 is a turn based strategy game. Each turn the "recorder" mod exports the current game state via the game's built in API and exports to a sqlite database.

## Development

The "harness" mod is a companion mod that suppresses the beginning of the game and the age transition screen. It also enables autoplay.

The "probe" mod is a companion mod that exports the game state to a file. It is used to debug the recorder mod.

The "driver" tool is a command line tool designed for agents to be able to run the game autonomously. It is used to debug across the board.

## Legal

This project is not affiliated with Firaxis Games or 2K Games. It is a personal project and is not intended to be used for any commercial purposes.
