- QuarkNet CRMD 6000 on the agent: with `deviceType: "quarknet-6000"` the daemon runs a QuarkNet agent
  that configures the board (`CD`, queries, thresholds, coincidence, gate, `ST 3 n`, read-back, `CE`),
  keeps every line in both directions in the raw layer, and stores triggers, scaler intervals and
  complete minutes locally. A new session starts on every reconnect, board reset or configuration
  change; a failed start is shown in the status and the event log and never enables counting.
