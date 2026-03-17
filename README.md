# Mafia Night (HTML/CSS/JS + WebSocket)

Multiplayer social deduction game with **Lobby → Role Reveal → Night → Discussion → Voting → Results → Game Over**.

## Requirements

- Node.js (recommended v18+)

## Run

From this folder:

```bash
npm install
npm start
```

Then open the game:

- On this PC: `http://localhost:3000`
- On your LAN/Wi‑Fi: `http://<your-ip>:3000` (friends can join with the room code)

## How to play (quick)

- **Create room**, share the **room code**
- Players **join** the room
- Host clicks **Start game**
- During **Night**:
  - **Mafia** marks targets (2 targets if total players ≥ 15)
  - **Doctor** chooses a save target
- During **Discussion**: use the chat to accuse/defend
- During **Voting**: everyone votes once (ties = no elimination)
- **Bomber**: if eliminated, picks 1 player to eliminate too

## Notes

- This is a minimal “server authoritative” implementation for multiplayer rooms and real-time chat/state.
- Voice chat is not included (future upgrade).

