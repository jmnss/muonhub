- The agent no longer keeps every chunk read from the device in memory: a recording from the virtual
  QuarkNet board grew by about 90 MB every 10 minutes (it affected CosmicWatch detectors too).
- `quarknet record` says `NOT RECORDING` when the board answers but no minute can be stored, ends a
  session cleanly when the terminal is closed, and exits with code 3 when it recorded nothing.
- A QuarkNet status line whose scaler line was lost no longer makes the next interval look like
  lost events; the "no coincidences" alarm no longer fires on a busy computer, and ends with its
  session.
- `quarknet sessions` always shows a long science session that recorded no complete minute;
  `export --until DAY` includes that day, and a space works like `T` in dates.
- The virtual QuarkNet board no longer starts a trigger inside the previous one.
