# Wireless receiver heating circuit changes

When a room changes heating circuit, a BP or BR wireless receiver can need a new room list even when it has no room of its own. The heating circuit route requests a configuration refresh for the registered drivers of the old and new circuits. Detaching a room refreshes the previous driver. A repeated assignment does nothing.

For receivers with a known circuit mapping, the heating room bindings in field `0x015e` cover the circuits driven by that receiver in the same home. Hot water handling and the fallback when no circuit mapping exists are unchanged. The ten-room controller limit still applies.

## Regression coverage

Using the disposable MariaDB setup and migrations from the backend CI job, run `npx vitest run test/test_limits.test.js` from `ws-server`. The test assigns two synthetic receivers to different circuits, exercises removal, assignment, reassignment and a repeated request, and checks both the refresh targets and generated room bindings. It also checks rejection of an eleventh room.

Refresh delivery is stubbed. These tests cover server behaviour only. They do not confirm radio delivery, receiver firmware capacity, or physical boiler operation.
