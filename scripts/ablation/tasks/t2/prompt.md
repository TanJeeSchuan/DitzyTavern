Feature: let a Chat choose whose thoughts the Thoughts Box window lists.
- Add a per-Chat setup to the Thoughts Box (`src/boxes/thought`): `{ author: string }`, starting as `{ author: "" }`.
- An empty author lists every thought, as today. Otherwise the Thoughts window lists only thoughts from passages whose author's captured name equals the setup's author, ignoring case and surrounding whitespace.
- Refuse a setup whose author is longer than 80 characters.
- Give the writer a way to change the setting from the Thoughts window.
- Chats that already use the Thoughts Box keep working.
