- A QuarkNet drive listed in `disk.watch` that cannot be read (not mounted, a typo) no longer
  switches off the free-space guard: the data's own disk is still guarded, and the condition
  `disk-watch-unreadable` says which drive is not.
- `quarknet export` writes owner-only files, and refuses an output path that is a symbolic link or
  a directory of another user.
