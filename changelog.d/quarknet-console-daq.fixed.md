- A QuarkNet calibration session, or stopping while the board is silent, no longer stores minutes
  with zero coincidences that were never measured.
- The QuarkNet agent keeps up with high event rates: the local store syncs to disk every 10 seconds
  instead of at every line.
- A second QuarkNet command can no longer close the session of a running recording, and on WSL the
  free-space guard watches the Windows drive `C:` (configurable with `disk.watch`).
