Patches for the Z300 SANE backend clone (`~/dev/plustek-ephoto-z300`), not applied there yet.

- `edge_from-uninitialized.patch` (#1): the compiler's "w may be used uninitialized" warning in `edge_from`. Behaviour is unchanged (the new return cannot be reached). Not compiled here: this machine has no SANE headers. Apply with `git -C ~/dev/plustek-ephoto-z300 apply ~/dev/recollect/scanstation/patches/edge_from-uninitialized.patch`, rebuild, and check one scan.
